"use client";

import { Text } from "@react-three/drei";
import { invalidate, useFrame } from "@react-three/fiber";
import { useEffect, useRef, useState } from "react";
import type { Group, Mesh, MeshBasicMaterial } from "three";
import { currentSfxSource } from "@/lib/audio/gameSfx";
import { PLAYER_COLORS, TILE_SIZE } from "@/lib/game/constants";
import { useGameStore } from "@/lib/game/store";
import type { CellKey, GameState, PermanentItem, PlayerKey } from "@/lib/game/store/types";

/**
 * Floating combat text + card-slam / spell-impact VFX.
 *
 * A single store subscriber diffs the board between updates and turns the
 * diff into transient 3D effects, mirroring the sound director
 * (`gameSfx.ts`) so visual juice and audio stay in lock-step:
 *   - summon  -> owner-coloured shockwave ring (card slam)
 *   - destroy -> grey shockwave ring (removal / impact)
 *   - damage  -> red "-N" floating text over the target
 *   - heal    -> green "+N" floating text
 *   - counter -> gold "+N" / purple "-N" floating text (permanents & avatars)
 *   - life    -> red/green floating text over the avatar
 *
 * Cosmetic re-projections (source "silent") are absorbed without emitting,
 * and a burst guard suppresses summon/destroy storms on load/reset/resync.
 */

const SEATS: PlayerKey[] = ["p1", "p2"];

const FLOAT_LIFETIME_MS = 900;
const FADE_BUFFER_MS = 150;
const RISE_HEIGHT = 0.7;
const BASE_Y = 0.22;
const FONT_SIZE = 0.34;

const RING_LIFETIME_MS = 420;
const RING_START_SCALE = 0.12;
const RING_OUTER_RADIUS = 0.46;

const MAX_BOARD_MOVES = 12;

const C_DAMAGE = "#ff6b6b";
const C_HEAL = "#6ee7a0";
const C_COUNTER_UP = "#ffd166";
const C_COUNTER_DOWN = "#c39bff";
const C_DESTROY = "#9aa0a6";

type FxKind = "damage" | "heal" | "counter" | "summon" | "destroy";

type FxItem = {
  id: string;
  kind: FxKind;
  x: number;
  z: number;
  text?: string;
  color: string;
  bornAt: number;
};

type Snapshot = {
  matchId: string | null;
  cells: Map<string, CellKey>;
  owners: Map<string, 1 | 2>;
  damage: Map<string, number>;
  counters: Map<string, number>;
  avatarPos: Map<PlayerKey, [number, number] | null>;
  avatarCounters: Map<PlayerKey, number>;
  life: Map<PlayerKey, number>;
  boardSize: { w: number; h: number } | null;
};

function cellToWorld(cellKey: CellKey, size: { w: number; h: number }): { x: number; z: number } {
  const [cx, cy] = cellKey.split(",").map(Number);
  const offsetX = -((size.w - 1) * TILE_SIZE) / 2;
  const offsetY = -((size.h - 1) * TILE_SIZE) / 2;
  return { x: offsetX + cx * TILE_SIZE, z: offsetY + cy * TILE_SIZE };
}

function buildSnapshot(state: GameState): Snapshot {
  const cells = new Map<string, CellKey>();
  const owners = new Map<string, 1 | 2>();
  const damage = new Map<string, number>();
  const counters = new Map<string, number>();

  const permanents = state.permanents;
  if (permanents) {
    for (const [cellKey, items] of Object.entries(permanents)) {
      if (!Array.isArray(items)) continue;
      for (const item of items as PermanentItem[]) {
        const id = item?.instanceId ?? item?.card?.instanceId;
        if (!id) continue;
        cells.set(id, cellKey as CellKey);
        owners.set(id, item.owner);
        damage.set(id, item?.damage ?? 0);
        counters.set(id, item?.counters ?? 0);
      }
    }
  }

  const avatarPos = new Map<PlayerKey, [number, number] | null>();
  const avatarCounters = new Map<PlayerKey, number>();
  for (const seat of SEATS) {
    const av = state.avatars?.[seat];
    avatarPos.set(seat, av?.pos ?? null);
    avatarCounters.set(seat, av?.counters ?? 0);
  }

  const life = new Map<PlayerKey, number>();
  for (const seat of SEATS) {
    const p = state.players?.[seat];
    if (p) life.set(seat, p.life);
  }

  const size = state.board?.size ?? null;

  return {
    matchId: state.matchId ?? null,
    cells,
    owners,
    damage,
    counters,
    avatarPos,
    avatarCounters,
    life,
    boardSize: size ? { w: size.w, h: size.h } : null,
  };
}

function diffInto(
  prev: Snapshot,
  next: Snapshot,
  emit: (fx: Omit<FxItem, "id" | "bornAt">) => void,
): void {
  if (prev.matchId !== next.matchId) return;
  const size = next.boardSize;
  if (!size) return;

  const added: string[] = [];
  for (const id of next.cells.keys()) if (!prev.cells.has(id)) added.push(id);
  const removed: string[] = [];
  for (const id of prev.cells.keys()) if (!next.cells.has(id)) removed.push(id);

  const burst = added.length + removed.length > MAX_BOARD_MOVES;

  if (!burst) {
    for (const id of added) {
      const cell = next.cells.get(id);
      if (!cell) continue;
      const { x, z } = cellToWorld(cell, size);
      const owner = next.owners.get(id);
      emit({
        kind: "summon",
        x,
        z,
        color: owner === 1 ? PLAYER_COLORS.p1 : PLAYER_COLORS.p2,
      });
    }
    for (const id of removed) {
      const cell = prev.cells.get(id);
      if (!cell) continue;
      const { x, z } = cellToWorld(cell, size);
      emit({ kind: "destroy", x, z, color: C_DESTROY });
    }
  }

  // Permanent damage.
  for (const [id, dmg] of next.damage) {
    const was = prev.damage.get(id) ?? 0;
    if (dmg > was) {
      const cell = next.cells.get(id) ?? prev.cells.get(id);
      if (cell) {
        emit({
          kind: "damage",
          ...cellToWorld(cell, size),
          text: `-${dmg - was}`,
          color: C_DAMAGE,
        });
      }
    }
  }

  // Permanent counters.
  for (const [id, c] of next.counters) {
    const was = prev.counters.get(id) ?? 0;
    const delta = c - was;
    if (delta !== 0) {
      const cell = next.cells.get(id) ?? prev.cells.get(id);
      if (cell) {
        emit({
          kind: "counter",
          ...cellToWorld(cell, size),
          text: `${delta > 0 ? "+" : ""}${delta}`,
          color: delta > 0 ? C_COUNTER_UP : C_COUNTER_DOWN,
        });
      }
    }
  }

  // Avatar counters + life.
  for (const seat of SEATS) {
    const wasC = prev.avatarCounters.get(seat) ?? 0;
    const nowC = next.avatarCounters.get(seat) ?? 0;
    const wasL = prev.life.get(seat);
    const nowL = next.life.get(seat);

    if (nowC !== wasC) {
      const pos = next.avatarPos.get(seat);
      if (pos) {
        const delta = nowC - wasC;
        emit({
          kind: "counter",
          ...cellToWorld(`${pos[0]},${pos[1]}` as CellKey, size),
          text: `${delta > 0 ? "+" : ""}${delta}`,
          color: delta > 0 ? C_COUNTER_UP : C_COUNTER_DOWN,
        });
      }
    }

    if (wasL != null && nowL != null && nowL !== wasL) {
      const pos = next.avatarPos.get(seat);
      if (pos) {
        const delta = nowL - wasL;
        emit({
          kind: delta > 0 ? "heal" : "damage",
          ...cellToWorld(`${pos[0]},${pos[1]}` as CellKey, size),
          text: `${delta > 0 ? "+" : ""}${delta}`,
          color: delta > 0 ? C_HEAL : C_DAMAGE,
        });
      }
    }
  }
}

function easeOutBack(x: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

type MaterialLike = {
  opacity?: number;
  transparent?: boolean;
  depthTest?: boolean;
  depthWrite?: boolean;
  needsUpdate?: boolean;
};

function FloatingText({ fx, onExpire }: { fx: FxItem; onExpire: (id: string) => void }) {
  const groupRef = useRef<Group>(null);
  const textRef = useRef<Mesh>(null);
  const start = useRef(fx.bornAt);

  useEffect(() => {
    const mat = textRef.current?.material as MaterialLike | undefined;
    if (mat) {
      mat.depthTest = false;
      mat.depthWrite = false;
      mat.transparent = true;
      mat.needsUpdate = true;
    }
    if (textRef.current) textRef.current.renderOrder = 1000;
  }, []);

  useFrame(() => {
    const g = groupRef.current;
    if (!g) return;
    const elapsed = Date.now() - start.current;
    const t = Math.min(1, elapsed / FLOAT_LIFETIME_MS);

    g.position.y = BASE_Y + (1 - Math.pow(1 - t, 2)) * RISE_HEIGHT;
    g.scale.setScalar(t < 0.15 ? easeOutBack(t / 0.15) : 1);

    const fade = t > 0.65 ? Math.max(0, 1 - (t - 0.65) / 0.35) : 1;
    const mat = textRef.current?.material as MaterialLike | undefined;
    if (mat) mat.opacity = fade;

    if (elapsed > FLOAT_LIFETIME_MS + FADE_BUFFER_MS) onExpire(fx.id);
    else invalidate();
  });

  return (
    <group ref={groupRef} position={[fx.x, BASE_Y, fx.z]}>
      <Text
        ref={textRef}
        fontSize={FONT_SIZE}
        color={fx.color}
        anchorX="center"
        anchorY="middle"
        fontWeight={800}
        outlineWidth={0.04}
        outlineColor="#000000"
      >
        {fx.text}
      </Text>
    </group>
  );
}

function ImpactRing({ fx, onExpire }: { fx: FxItem; onExpire: (id: string) => void }) {
  const meshRef = useRef<Mesh>(null);
  const matRef = useRef<MeshBasicMaterial>(null);
  const start = useRef(fx.bornAt);

  useFrame(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    const elapsed = Date.now() - start.current;
    const t = Math.min(1, elapsed / RING_LIFETIME_MS);

    mesh.scale.setScalar(RING_START_SCALE + (1 - RING_START_SCALE) * t);
    if (matRef.current) matRef.current.opacity = Math.max(0, 1 - t);

    if (elapsed > RING_LIFETIME_MS + FADE_BUFFER_MS) onExpire(fx.id);
    else invalidate();
  });

  return (
    <group position={[fx.x, 0.05, fx.z]} rotation-x={-Math.PI / 2}>
      <mesh ref={meshRef} renderOrder={999}>
        <ringGeometry args={[RING_OUTER_RADIUS - 0.08, RING_OUTER_RADIUS, 64]} />
        <meshBasicMaterial
          ref={matRef}
          color={fx.color}
          transparent
          opacity={0.9}
          depthTest={false}
          depthWrite={false}
        />
      </mesh>
    </group>
  );
}

export function CombatFxLayer() {
  const [items, setItems] = useState<FxItem[]>([]);
  const prevRef = useRef<Snapshot | null>(null);
  const baselineRef = useRef<{
    permanents?: unknown;
    avatars?: unknown;
    players?: unknown;
  } | null>(null);
  const idRef = useRef(0);

  useEffect(() => {
    const initial = useGameStore.getState();
    prevRef.current = buildSnapshot(initial);
    baselineRef.current = {
      permanents: initial.permanents,
      avatars: initial.avatars,
      players: initial.players,
    };

    const unsub = useGameStore.subscribe((state) => {
      const base = baselineRef.current;
      if (
        base &&
        base.permanents === state.permanents &&
        base.avatars === state.avatars &&
        base.players === state.players
      ) {
        return;
      }

      const next = buildSnapshot(state);
      const source = currentSfxSource();

      if (prevRef.current && source !== "silent") {
        const batch: Omit<FxItem, "id" | "bornAt">[] = [];
        diffInto(prevRef.current, next, (fx) => batch.push(fx));
        if (batch.length) {
          const bornAt = Date.now();
          setItems((prev) => [
            ...prev,
            ...batch.map((fx) => ({ ...fx, id: `fx-${++idRef.current}`, bornAt })),
          ]);
        }
      }

      prevRef.current = next;
      baselineRef.current = {
        permanents: state.permanents,
        avatars: state.avatars,
        players: state.players,
      };
    });

    return unsub;
  }, []);

  const removeItem = (id: string) =>
    setItems((prev) => prev.filter((fx) => fx.id !== id));

  return (
    <group>
      {items.map((fx) =>
        fx.kind === "summon" || fx.kind === "destroy" ? (
          <ImpactRing key={fx.id} fx={fx} onExpire={removeItem} />
        ) : (
          <FloatingText key={fx.id} fx={fx} onExpire={removeItem} />
        ),
      )}
    </group>
  );
}
