import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDemoProject, createCamera, addMedia, pruneMedia, projectToJSON, projectFromJSON, History, mergeFurniture, splitFurniture,
  linkDoors, removeOpening, removeRoom, importRooms, duplicateFurniture, resetToScan, resizeFurniture,
} from '../src/model.js';
import { openingSegment, roomShape, reshapeRoom, splitRoomEdge, removeRoomVertex, moveEdge, localToWorld } from '../src/geometry.js';

const PNG = 'data:image/png;base64,AAAA';
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const centers = (room) => room.openings.map((op) => {
  const { p0, p1 } = openingSegment(room.outline, op);
  return [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
});
const sameCenters = (a, b) => a.forEach((p, i) => { near(p[0], b[i][0]); near(p[1], b[i][1]); });

test('eksport i import JSON zachowuje mocowanie, połączenia drzwi i źródło zdjęcia', () => {
  const p = createDemoProject();
  const [a, b] = p.rooms;
  a.furniture[0].mount = 'wall';
  assert.ok(linkDoors(p, a.id, a.openings[0].id, b.id, b.openings[0].id));
  const used = addMedia(p, PNG, {});
  addMedia(p, PNG, {}); // nieużywane — nie trafia do pliku
  p.cameras = [createCamera({ mediaId: used, source: 'quest-webxr' })];
  const q = projectFromJSON(JSON.parse(JSON.stringify(projectToJSON(p))));
  assert.equal(q.rooms[0].furniture[0].mount, 'wall');
  assert.equal(q.rooms[0].openings[0].link.roomId, b.id);
  assert.equal(q.cameras[0].source, 'quest-webxr');
  assert.deepEqual(Object.keys(q.media), [used]);
});

test('cofnij przywraca siatkę usuniętego pokoju, zdjęcie i poprawiony model', () => {
  let p = createDemoProject();
  const id = addMedia(p, PNG, {});
  p.rooms[0].scan.mesh = { positions: new Float32Array(9), indices: new Uint32Array(3) };
  p.cameras = [createCamera({ mediaId: id })];
  p.refModel = { modelId: 'm1', bind: {} };
  p.models = { m1: { name: 'x', data: new ArrayBuffer(4) } };
  const h = new History(p);
  p.rooms.shift();
  h.commit(p);
  p.cameras = [];
  h.commit(p);
  delete p.models; delete p.refModel;
  h.commit(p);
  p = h.undo(p);
  assert.ok(p.models.m1.data);
  p = h.undo(p);
  assert.ok(p.media[p.cameras[0].mediaId]);
  p = h.undo(p);
  assert.ok(p.rooms[0].scan.mesh.positions);
  assert.equal(h.canUndo, false);
});

test('historia pomija zapis i ustawienia wyglądu, a cofanie ich nie zmienia', () => {
  let p = createDemoProject();
  p.view = { live: { mesh: 0.2 } };
  const h = new History(p);
  p.updatedAt = 'później';
  p.view.live.mesh = 0.45;
  assert.equal(h.commit(p), false);
  p.rooms[0].furniture[0].x += 1;
  assert.equal(h.commit(p), true);
  p = h.undo(p);
  assert.equal(p.view.live.mesh, 0.45);
});

test('pruneMedia usuwa tylko nieużywane zdjęcia', () => {
  const p = createDemoProject();
  const a = addMedia(p, PNG, {}), b = addMedia(p, PNG, {});
  p.rooms[0].furniture[0].photos = [a];
  pruneMedia(p);
  assert.ok(p.media[a]);
  assert.ok(!p.media[b]);
});

test('scalanie i rozdzielanie zachowuje zdjęcia, link i położenie mebli z modelu', () => {
  const p = createDemoProject();
  const [, t, s] = p.rooms[0].furniture;
  Object.assign(t, { photos: ['a'], rot: 0.4 });
  Object.assign(s, { photos: ['b'], link: 'https://x', y: 0.3 });
  const poses = new Map([t, s].map((f) => [f.id, { x: f.x, z: f.z, y: f.y || 0, rot: f.rot }]));
  const check = (f) => {
    for (const r of f.refs) {
      const o = poses.get(r.fid);
      if (!o) continue; // sama bryła scalona
      const [x, z] = localToWorld(f, r.x, r.z);
      near(x, o.x); near(z, o.z); near((f.y || 0) + r.y, o.y);
      near(Math.cos(f.rot + r.rot), Math.cos(o.rot));
    }
  };
  const m = mergeFurniture(p, [t.id, s.id]);
  assert.deepEqual([...m.photos].sort(), ['a', 'b']);
  assert.equal(m.link, 'https://x');
  assert.ok(poses.has(m.refs[0].fid) && m.refs.length === 2);
  check(m);
  const parts = splitFurniture(p, m.id);
  assert.equal(parts[0].photos.length, 2);
  assert.equal(parts[0].refs.length, 3);
  check(parts[0]);
});

test('drzwi i okna zostają na miejscu po zmianie ścian', () => {
  const room = createDemoProject().rooms[0];
  const c0 = centers(room);
  splitRoomEdge(room, 0); // okno na ścianie 0
  assert.equal(room.outline.length, 7);
  sameCenters(centers(room), c0);
  removeRoomVertex(room, 1);
  assert.equal(room.outline.length, 6);
  sameCenters(centers(room), c0);
  // przesunięcie ściany 0: okno na ścianie 1 nie jedzie za narożnikiem
  const base = roomShape(room);
  for (const d of [0.2, 0.5, 0.1]) reshapeRoom(room, moveEdge(base.outline, 0, d), base);
  near(centers(room)[1][1], c0[1][1]);
});

test('usunięcie narożnika 0 poprawnie przenumerowuje ściany', () => {
  const room = createDemoProject().rooms[1];
  splitRoomEdge(room, 3);
  const c = centers(room);
  room.outline = [...room.outline.slice(4), ...room.outline.slice(0, 4)]; // nowy narożnik na indeksie 0
  room.openings.forEach((o) => { o.edge = (o.edge + 1) % 5; });
  sameCenters(centers(room), c);
  removeRoomVertex(room, 0);
  sameCenters(centers(room), c);
});

test('usunięcie drzwi lub pokoju rozłącza drugą stronę', () => {
  for (const how of ['op', 'room']) {
    const p = createDemoProject();
    const [a, b] = p.rooms;
    linkDoors(p, a.id, a.openings[0].id, b.id, b.openings[0].id);
    if (how === 'op') removeOpening(p, a.id, a.openings[0].id); else removeRoom(p, a.id);
    assert.ok(!b.openings[0].link);
  }
});

test('dołączanie pokoi: nowe identyfikatory, zdjęcia, połączenia, bez nakładania', () => {
  const p = createDemoProject();
  const src = projectToJSON(p);
  const [a, b] = p.rooms;
  linkDoors(src, a.id, a.openings[0].id, b.id, b.openings[0].id);
  a.furniture[0].photos = [addMedia(src, PNG, {})];
  const json = JSON.stringify(projectToJSON(src));
  const target = createDemoProject();
  for (let i = 0; i < 2; i++) assert.equal(importRooms(target, projectFromJSON(JSON.parse(json))), 2);
  const ids = target.rooms.flatMap((r) => [r.id, ...r.furniture.map((f) => f.id), ...r.openings.map((o) => o.id)]);
  assert.equal(new Set(ids).size, ids.length);
  const r = target.rooms[2];
  assert.equal(r.openings[0].link.roomId, target.rooms[3].id);
  assert.ok(target.media[r.furniture[0].photos[0]]);
});

test('kopia mebla i powrót do wymiarów ze skanu', () => {
  const room = createDemoProject().rooms[0];
  const f = room.furniture[1];
  f.refs = [{ fid: 'x', x: 0, z: 0, y: 0, rot: 0 }];
  const c = duplicateFurniture(room, f);
  assert.ok(!c.refs && !c.scanned && c.id !== f.id);
  resizeFurniture(f, 'w', 3);
  f.x += 1;
  resetToScan(f);
  near(f.w, f.scanned.w); near(f.x, f.scanned.x);
});
