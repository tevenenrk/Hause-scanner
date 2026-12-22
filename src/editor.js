// Edytor makiety (PC / przeglądarka Questa w trybie 2D).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/CSS2DRenderer.js';
import { GLTFExporter } from 'three/addons/GLTFExporter.js';
import { ApartmentView } from './roomView.js';
import {
  computeConflicts, computeClearances, snapToWalls, alignRotationToNearestWall, edgeOf, moveEdge, setEdgeLength,
  roomShape, reshapeRoom, splitRoomEdge, removeRoomVertex, projectT, worldToRoom, roomToWorld, roomContainsWorldPoint, polygonCentroid, polygonArea,
  normalizeAngle, rad, deg, localToWorld, worldToLocal, mountOf, attachToWall,
} from './geometry.js';
import {
  History, createFurniture, createOpening, createRoom, findFurniture, snapshotScanned, projectToJSON, projectFromJSON, uid, removeOpening, removeRoom, importRooms, duplicateFurniture, resetToScan,
  mergeFurniture, splitFurniture, resizeFurniture, linkDoors, unlinkDoor, addMedia, createCamera, pruneMedia, ensureVariants, switchVariant, createVariant, deleteVariant, activeVariant,
} from './model.js';
import { FURNITURE_TYPES, TYPE_KEYS, TEMPLATES, PALETTE, typeName, typeColor } from './labels.js';
import { saveProject } from './store.js';
import { applyScanShape, applyBoxShape } from './scanShape.js';
import { checkRoom, verdictText } from './scanCheck.js';
import { loadRefModel, hasRefModel, refSettings, addRefModelData, removeRefModel, bindPiece } from './refModel.js';

const cm = (m) => Math.round(m * 1000) / 10; // metry -> cm z dokładnością 1 mm
const fmtCm = (m) => `${Math.round(m * 100)} cm`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/** Wczytuje zdjęcie z pliku i zmniejsza do max `maxSize` px (JPEG). */
export function loadImageFile(file, maxSize = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve({ data: c.toDataURL('image/jpeg', 0.85), w, h, name: file.name });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Nie udało się wczytać zdjęcia ' + file.name)); };
    img.src = url;
  });
}

export function safeName(s) {
  return String(s || 'projekt').replace(/ł/g, 'l').replace(/Ł/g, 'L').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'projekt';
}

/** innerHTML tylko, gdy treść się zmieniła (np. lista zdjęć nie dekoduje obrazów przy każdym ruchu mebla). */
function setHTML(el, html) {
  if (el._html === html) return;
  el._html = html;
  el.innerHTML = html;
}

export class Editor {
  constructor({ onStartXR, toast, onProjectReplaced }) {
    this.onStartXR = onStartXR;
    this.toast = toast;
    this.onProjectReplaced = onProjectReplaced;
    this.project = null;
    this.mode = 'furniture';
    this.view = '3d';
    this.selection = null;
    this.extra = new Set(); // dodatkowo zaznaczone meble (Shift/Ctrl+klik)
    this.opts = { showMesh: false, showGhosts: true, showLabels: true, showZones: true, snap: true, wallMode: 'low' };
    this.conflicts = new Map();
    this.measure = [];
    this.drag = null;
    this.saveTimer = null;
    this.xrSupported = false;

    this.el = {
      root: document.getElementById('editor'),
      viewport: document.getElementById('viewport'),
      hint: document.getElementById('viewport-hint'),
      props: document.getElementById('props'),
      roomList: document.getElementById('room-list'),
      issues: document.getElementById('issues'),
      verify: document.getElementById('verify-card'),
      variants: document.getElementById('variants'),
      check: document.getElementById('check-card'),
      cameras: document.getElementById('cameras'),
      matchUI: document.getElementById('match-ui'),
      matchPhoto: document.getElementById('match-photo'),
      saveStatus: document.getElementById('save-status'),
      projectName: document.getElementById('project-name'),
    };
    this.initThree();
    this.initUI();
  }

  // ======================= Three.js =======================
  initThree() {
    const vp = this.el.viewport;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.shadowMap.autoUpdate = false; // cienie liczone po zmianie sceny, nie przy samym obracaniu widoku
    vp.appendChild(this.renderer.domElement);
    this.labelRenderer = new CSS2DRenderer();
    Object.assign(this.labelRenderer.domElement.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
    vp.appendChild(this.labelRenderer.domElement);

    this.scene = new THREE.Scene();
    const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    this.scene.background = new THREE.Color(dark ? 0x2a3037 : 0xdfe4ea);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f96, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(6, 12, 4);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -15, right: 15, top: 15, bottom: -15, near: 0.5, far: 40 });
    this.sun = sun;
    this.scene.add(sun, sun.target);
    const grid = new THREE.GridHelper(60, 60, dark ? 0x4a525c : 0xb8c0ca, dark ? 0x353c44 : 0xcdd3da);
    grid.position.y = -0.002;
    this.scene.add(grid);

    this.view3d = new ApartmentView({ mode: 'editor' });
    this.scene.add(this.view3d.group);
    this.overlay = new THREE.Group();
    this.scene.add(this.overlay);

    this.persp = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
    this.persp.position.set(6, 8, 10);
    this.ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 200);
    this.ortho.position.set(0, 50, 0);
    this.ortho.up.set(0, 0, -1);
    this.ortho.lookAt(0, 0, 0);

    this.controls3d = new OrbitControls(this.persp, this.renderer.domElement);
    this.controls3d.enableDamping = true;
    this.controls3d.maxPolarAngle = Math.PI / 2 - 0.02;
    this.controlsTop = new OrbitControls(this.ortho, this.renderer.domElement);
    this.controlsTop.enableRotate = false;
    this.controlsTop.screenSpacePanning = true;
    this.controlsTop.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    this.controlsTop.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN };
    this.controlsTop.enabled = false;

    this.raycaster = new THREE.Raycaster();
    this.floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(vp);
    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e), { capture: true });
    canvas.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this.onPointerUp(e, true));
    canvas.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.running = false;
    // rysuje tylko, gdy coś się zmieniło — bezczynny edytor nie grzeje komputera ani gogli
    const loop = () => {
      if (!this.running) return;
      requestAnimationFrame(loop);
      const moved = this.activeControls.update();
      if (!moved && !this.dirty) return;
      if (this.view3d.refRoot) { this.view3d.updateCutaway(this.camera.position); this.renderer.shadowMap.needsUpdate = true; }
      this.dirty = false;
      this.renderer.render(this.scene, this.camera);
      this.labelRenderer.render(this.scene, this.camera);
    };
    this.loop = loop;
  }

  /** Poproś o narysowanie następnej klatki (razem z cieniami). */
  invalidate() {
    this.dirty = true;
    this.renderer.shadowMap.needsUpdate = true;
  }

  get camera() { return this.view === 'top' ? this.ortho : this.persp; }
  /** Opcje widoku z uwzględnieniem trybu „Makieta”. */
  get viewOpts() {
    return this.view === 'model' ? { ...this.opts, wallMode: 'full', showLabels: false, showGhosts: false, showZones: false } : this.opts;
  }
  get activeControls() { return this.view === 'top' ? this.controlsTop : this.controls3d; }

  resize() {
    this.invalidate();
    const vp = this.el.viewport;
    const w = Math.max(1, vp.clientWidth), h = Math.max(1, vp.clientHeight);
    this.renderer.setSize(w, h);
    this.labelRenderer.setSize(w, h);
    this.persp.aspect = w / h;
    this.renderer.setScissorTest(false);
    if (this.matchCam) {
      // tryb dopasowania: obraz o proporcjach zdjęcia, wyśrodkowany (z pasami)
      const a = this.matchCam.aspect || 4 / 3;
      let rw = w, rh = w / a;
      if (rh > h) { rh = h; rw = h * a; }
      const x = (w - rw) / 2, y = (h - rh) / 2;
      this.renderer.setViewport(x, y, rw, rh);
      this.renderer.setScissor(x, y, rw, rh);
      this.renderer.setScissorTest(true);
      this.persp.aspect = a;
      Object.assign(this.el.matchPhoto.style, { left: `${x}px`, top: `${y}px`, width: `${rw}px`, height: `${rh}px` });
    }
    this.persp.updateProjectionMatrix();
    const half = this.orthoHalf || 5;
    this.ortho.left = -half * (w / h);
    this.ortho.right = half * (w / h);
    this.ortho.top = half;
    this.ortho.bottom = -half;
    this.ortho.updateProjectionMatrix();
  }

  frameAll() {
    const box = new THREE.Box3();
    for (const room of this.project.rooms) for (const p of room.outline) {
      const w = roomToWorld(room, p);
      box.expandByPoint(new THREE.Vector3(w[0], 0, w[1]));
    }
    if (box.isEmpty()) box.set(new THREE.Vector3(-3, 0, -3), new THREE.Vector3(3, 0, 3));
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const r = Math.max(size.x, size.z, 3);
    this.controls3d.target.copy(c);
    this.persp.position.set(c.x + r * 0.35, r * 1.05, c.z + r * 0.95);
    this.persp.lookAt(c);
    this.controlsTop.target.set(c.x, 0, c.z);
    this.ortho.position.set(c.x, 50, c.z);
    this.ortho.lookAt(c.x, 0, c.z);
    this.orthoHalf = r * 0.62;
    this.ortho.zoom = 1;
    this.sun.position.set(c.x + 6, 12, c.z + 4);
    this.sun.target.position.copy(c);
    this.resize();
  }

  // ======================= cykl życia =======================
  open(project, { xrSupported = false, vrSupported = false } = {}) {
    this.flushSave(); // niezapisane zmiany poprzedniego projektu
    this.exitMatch();
    Object.assign(this, { mergePick: null, doorPick: null, guideId: null, refModel: null, refLoading: null, drag: null, down: null, softTimer: null, lastPropsKey: null, showHoles: false });
    this.extra.clear();
    this.project = project;
    ensureVariants(project);
    pruneMedia(project);
    this.xrSupported = xrSupported;
    this.vrSupported = vrSupported;
    this.history = new History(project);
    this.selection = null;
    this.measure = [];
    this.el.projectName.value = project.name;
    this.el.root.hidden = false;
    this.setMode('furniture');
    this.setView(this.view);
    this.resize();
    this.refresh();
    this.frameAll();
    this.updateXRButtons();
    if (!this.running) { this.running = true; this.loop(); }
    this.el.saveStatus.textContent = 'Zapisano';
    this.ensureRefModel();
    this.checkResults = null;
    clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => this.runCheck(), 400);
  }

  /** Kontrola skanu wszystkich pokoi (liczona na żądanie — pokrycie siatką kosztuje chwilę). */
  runCheck() {
    if (!this.project) return;
    this.checkResults = this.project.rooms.map((room) => ({ room, res: checkRoom(room) }));
    this.checkStale = false;
    this.renderCheck();
    this.updateOverlay();
  }

  renderCheck() {
    const el = this.el.check;
    if (!this.project.rooms.length) { el.hidden = true; return; }
    el.hidden = false;
    if (!this.checkResults) {
      el.innerHTML = '<h3>Kontrola skanu</h3><div class="btns"><button data-check-run>✔ Sprawdź skan</button></div>';
      return;
    }
    if (this.checkResults.length !== this.project.rooms.length || this.checkResults.some(({ room }) => !this.project.rooms.includes(room))) {
      // pokoje się zmieniły (np. powrót ze skanu) — sprawdź od nowa
      clearTimeout(this.checkTimer);
      this.checkTimer = setTimeout(() => this.runCheck(), 50);
    }
    const icon = { error: '✖', warn: '⚠', info: 'ℹ' };
    const blocks = this.checkResults.map(({ room, res }, ri) => `
      <div class="verdict ${res.verdict}">${esc(room.name)}: ${esc(verdictText(res))}</div>
      ${res.issues.map((it, ii) => `<div class="issue ${it.level === 'error' ? '' : it.level}" data-issue="${ri}:${ii}">${icon[it.level]} ${esc(it.text)}</div>`).join('')}`).join('');
    el.innerHTML = `<h3>Kontrola skanu</h3>${blocks}
      <div class="btns">
        <button data-check-run>↻ Sprawdź ponownie</button>
        <label><input type="checkbox" data-check-holes ${this.showHoles ? 'checked' : ''}> pokaż niezeskanowane miejsca</label>
        ${this.checkStale ? '<span class="stale">(po zmianach — sprawdź ponownie)</span>' : ''}
      </div>`;
  }

  onCheckClick(e) {
    if (e.target.closest('[data-check-run]')) { this.runCheck(); return; }
    const h = e.target.closest('[data-check-holes]');
    if (h) { this.showHoles = h.checked; this.updateOverlay(); return; }
    const it = e.target.closest('[data-issue]');
    if (!it) return;
    const [ri, ii] = it.dataset.issue.split(':').map(Number);
    const { room, res } = this.checkResults[ri];
    const issue = res.issues[ii];
    if (issue.fid && findFurniture(this.project, issue.fid)) {
      this.setMode('furniture');
      this.guideId = issue.fid;
      this.select({ kind: 'furniture', id: issue.fid });
      const obj = this.view3d.furnitureObjects.get(issue.fid);
      if (obj) this.focusOn(obj.getWorldPosition(new THREE.Vector3()));
    } else if (issue.edge !== undefined) {
      this.setMode('walls');
      this.select({ kind: 'edge', roomId: room.id, index: issue.edge });
    } else if (issue.point) {
      this.showHoles = true;
      const w = roomToWorld(room, issue.point);
      this.focusOn(new THREE.Vector3(w[0], 0, w[1]));
      this.renderCheck();
      this.updateOverlay();
    }
  }

  close() {
    this.running = false;
    this.exitMatch();
    this.flushSoft();
    this.el.root.hidden = true;
    return this.flushSave();
  }

  updateXRButtons() {
    const vr = document.getElementById('btn-vr');
    vr.disabled = !this.vrSupported;
    if (!this.vrSupported) vr.title = 'Dostępne w przeglądarce Meta Quest (WebXR VR). Na komputerze: ?emulate=office_small';
    for (const id of ['btn-scan', 'btn-mr']) {
      const b = document.getElementById(id);
      b.disabled = !this.xrSupported;
      if (!this.xrSupported) b.title = 'Dostępne w przeglądarce Meta Quest (WebXR AR). Na komputerze: dodaj ?emulate=office_small do adresu, aby przetestować w emulatorze.';
    }
  }

  // ======================= zmiany modelu =======================
  /** Pełne odświeżenie po zmianie (przebudowa sceny, paneli). */
  /** Wczytuje poprawiony model (GLB) projektu, jeśli jest i nie jest jeszcze wczytany. */
  async ensureRefModel() {
    const p = this.project;
    if (!hasRefModel(p)) {
      if (this.refModel) { this.refModel = null; this.refresh(); }
      return null;
    }
    const id = p.refModel.modelId;
    if (this.refModel && this.refModel.modelId === id) return this.refModel;
    if (this.refLoading && this.refLoading.id === id) return this.refLoading.promise;
    const promise = loadRefModel(p).then((rm) => {
      if (this.project !== p && !(this.project && this.project.refModel && this.project.refModel.modelId === id)) return null;
      this.refModel = rm;
      this.refLoading = null;
      this.refresh();
      return rm;
    }).catch((e) => {
      this.refLoading = null;
      console.error(e);
      this.toast('Nie udało się wczytać poprawionego modelu: ' + e.message, true);
      return null;
    });
    this.refLoading = { id, promise };
    return promise;
  }

  /** Co pokazać: poprawiony model czy bryły (ściany i pokoje edytuje się na bryłach). */
  refShow() {
    if (!this.refModel || !hasRefModel(this.project)) return null;
    if (this.mode === 'walls' || this.mode === 'rooms' || this.matchCam) return 'boxes';
    return refSettings(this.project).show;
  }

  async importRefModel(file) {
    try {
      const buf = await file.arrayBuffer();
      const magic = new TextDecoder().decode(new Uint8Array(buf, 0, 4));
      if (magic !== 'glTF') throw new Error('to nie jest plik .glb (binarny glTF)');
      const p = this.project;
      if (p.refModel && p.refModel.modelId) {
        if (!confirm('Projekt ma już poprawiony model. Zastąpić go nowym plikiem?')) return;
      }
      this.toast('Wczytywanie modelu…');
      const keep = p.refModel ? { offset: p.refModel.offset, show: p.refModel.show, mr: p.refModel.mr, model: p.refModel.model } : {};
      addRefModelData(p, buf, file.name);
      Object.assign(p.refModel, Object.fromEntries(Object.entries(keep).filter(([, v]) => v)));
      this.refModel = null;
      const rm = await loadRefModel(p);
      const st = refSettings(p);
      rm.setOffset(st.offset);
      const r = rm.autoBind(p, st);
      this.refModel = rm;
      this.selection = null;
      this.commit();
      await this.flushSave();
      this.toast(`Wczytano „${file.name}”: ${rm.pieceList.length} mebli w modelu — ${r.matched} połączono z bryłami${r.created ? `, ${r.created} dostało nowe bryły` : ''}. Przesuwaj je jak zwykłe meble.`);
    } catch (e) {
      console.error(e);
      this.toast('Nie udało się wczytać modelu: ' + e.message, true);
    }
  }

  refresh() {
    this.computeAllConflicts();
    const refShow = this.refShow();
    const refSt = refShow ? refSettings(this.project) : null;
    this.view3d.setOptions({ refModel: this.refModel, refShow, refSettings: refSt, refLook: refSt ? refSt.model : null });
    this.view3d.setOptions({ ...this.viewOpts, selection: this.selection, selectedId: this.selection && this.selection.kind === 'furniture' ? this.selection.id : null, selectedIds: this.extra, conflicts: this.conflicts, mode: this.mode, cameras: this.project.cameras || [], hiddenCameraId: this.matchCam ? this.matchCam.id : null });
    this.view3d.rebuild(this.project);
    this.updateOverlay();
    this.renderPanels();
    document.getElementById('btn-undo').disabled = !this.history.canUndo;
    document.getElementById('btn-redo').disabled = !this.history.canRedo;
  }

  computeAllConflicts() {
    this.conflicts = new Map();
    for (const room of this.project.rooms) for (const [id, list] of computeConflicts(room)) this.conflicts.set(id, list);
  }

  /** Zatwierdza zmianę: historia + zapis + odświeżenie. */
  commit() {
    clearTimeout(this.softTimer);
    this.softTimer = null;
    if (this.history.commit(this.project)) { this.scheduleSave(); if (this.checkResults) this.checkStale = true; }
    this.refresh();
  }

  /** Seria drobnych zmian (strzałki) = jeden krok „Cofnij”. */
  softCommit() {
    clearTimeout(this.softTimer);
    this.softTimer = setTimeout(() => this.flushSoft(), 500);
    this.refresh();
  }

  flushSoft() {
    if (!this.softTimer) return;
    clearTimeout(this.softTimer);
    this.softTimer = null;
    this.commit();
  }

  scheduleSave() {
    this.el.saveStatus.textContent = 'Zapisywanie…';
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushSave(), 600);
  }

  async flushSave() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      await saveProject(this.project);
      if (!this.saveTimer) this.el.saveStatus.textContent = 'Zapisano';
    } catch (e) {
      console.error(e);
      this.el.saveStatus.textContent = 'Błąd zapisu!';
      this.toast('Nie udało się zapisać projektu: ' + e.message, true);
    }
  }

  undo() {
    this.flushSoft();
    const p = this.history.undo(this.project);
    if (p) this.replaceProject(p);
  }

  redo() {
    this.flushSoft();
    const p = this.history.redo(this.project);
    if (p) this.replaceProject(p);
  }

  replaceProject(p) {
    this.exitMatch();
    this.project = p;
    this.mergePick = null;
    this.doorPick = null;
    this.lastPropsKey = null;
    this.el.projectName.value = p.name;
    this.validateSelection();
    this.scheduleSave();
    this.refresh();
    this.ensureRefModel(); // cofnięcie usunięcia / podmiany poprawionego modelu
    if (this.onProjectReplaced) this.onProjectReplaced(p);
  }

  validateSelection() {
    for (const id of [...this.extra]) if (!findFurniture(this.project, id)) this.extra.delete(id);
    const s = this.selection;
    if (!s) return;
    const room = s.roomId && this.project.rooms.find((r) => r.id === s.roomId);
    if (s.kind === 'camera') { if (!(this.project.cameras || []).some((c) => c.id === s.id)) this.selection = null; return; }
    if (s.kind === 'furniture' && !findFurniture(this.project, s.id)) this.selection = null;
    else if (s.kind !== 'furniture' && !room) this.selection = null;
    else if (s.kind === 'opening' && !room.openings.some((o) => o.id === s.id)) this.selection = null;
    else if ((s.kind === 'edge' || s.kind === 'vertex') && s.index >= room.outline.length) this.selection = null;
  }

  room(id) { return this.project.rooms.find((r) => r.id === id); }

  selected() {
    const s = this.selection;
    if (!s) return null;
    if (s.kind === 'furniture') return findFurniture(this.project, s.id);
    if (s.kind === 'camera') { const cam = (this.project.cameras || []).find((c) => c.id === s.id); return cam ? { cam } : null; }
    const room = this.room(s.roomId);
    if (!room) return null;
    if (s.kind === 'opening') return { room, op: room.openings.find((o) => o.id === s.id) };
    return { room };
  }

  select(sel, { keepExtra = false } = {}) {
    this.selection = sel;
    if (!keepExtra) this.extra.clear();
    this.refresh();
  }

  /** Shift/Ctrl+klik: dodaje/usuwa mebel z zaznaczenia wielokrotnego. */
  toggleExtra(id) {
    const s = this.selection;
    if (!s || s.kind !== 'furniture') return this.select({ kind: 'furniture', id });
    if (id === s.id) {
      // odznacz główny: następny z dodatkowych staje się głównym
      const next = [...this.extra][0];
      if (!next) return this.select(null);
      this.extra.delete(next);
      this.selection = { kind: 'furniture', id: next };
    } else if (this.extra.has(id)) this.extra.delete(id);
    else this.extra.add(id);
    this.refresh();
  }

  selectedFurnitureIds() {
    const s = this.selection;
    if (!s || s.kind !== 'furniture') return [];
    return [s.id, ...this.extra];
  }

  /** Prostopadłościan albo uproszczony kształt z trójkątów skanu. */
  applyShapeChoice(kind) {
    const s = this.selected();
    if (!s || !s.f) return;
    if (kind === 'box') { applyBoxShape(s.f); this.commit(); return; }
    const err = applyScanShape(s.room, s.f);
    if (err) this.toast(err, true);
    else this.toast(`Kształt ze skanu: ${s.f.parts.length} części.`);
    this.commit();
  }

  /** Łączenie drzwi: po wybraniu drzwi kliknij drzwi w drugim pokoju (ten pokój zostanie przesunięty). */
  startDoorPick() {
    const s = this.selection;
    if (!s || s.kind !== 'opening') return;
    const wall = parseFloat((document.getElementById('link-wall') || {}).value);
    this.doorPick = { roomId: s.roomId, id: s.id, wall: isFinite(wall) ? wall / 100 : 0.12 };
    if (this.mode !== 'walls') this.setMode('walls');
    this.el.hint.textContent = 'Łączenie drzwi: kliknij drzwi w drugim pokoju. Tamten pokój zostanie ustawiony tak, żeby drzwi były naprzeciw siebie. Esc anuluje.';
    this.toast('Kliknij drzwi w drugim pokoju.');
  }

  /** Tryb „wskaż drugą bryłę do scalenia” (karta rozpoznawania i panel mebla). */
  startMergePick() {
    const s = this.selection;
    if (!s || s.kind !== 'furniture') return;
    this.mergePick = s.id;
    if (this.mode !== 'furniture') this.setMode('furniture');
    this.el.hint.textContent = 'Scalanie: kliknij drugą bryłę (na widoku albo na liście), która należy do tego samego mebla. Esc anuluje.';
    this.toast('Kliknij drugą bryłę do scalenia.');
    this.renderVerify();
  }

  finishMergePick(otherId) {
    const first = this.mergePick;
    this.mergePick = null;
    this.setMode('furniture');
    const merged = mergeFurniture(this.project, [first, otherId]);
    if (!merged) return;
    this.extra.clear();
    this.selection = { kind: 'furniture', id: merged.id };
    this.commit();
    this.toast(`Scalono w „${merged.name}” — kształt złożony z ${merged.parts.length} brył (Ctrl+Z cofa).`);
  }

  mergeSelected() {
    const ids = this.selectedFurnitureIds();
    if (ids.length < 2) return this.toast('Zaznacz co najmniej 2 bryły (Shift/Ctrl + klik).');
    const merged = mergeFurniture(this.project, ids);
    if (!merged) return;
    this.extra.clear();
    this.selection = { kind: 'furniture', id: merged.id };
    this.commit();
    this.toast(`Scalono ${ids.length} bryły w „${merged.name}” (Ctrl+Z cofa).`);
  }

  // ======================= tryby i widoki =======================
  setMode(mode) {
    if (this.mode === 'measure' && mode !== 'measure') this.measure = [];
    this.mode = mode;
    if (mode === 'furniture' && this.selection && !['furniture', 'camera'].includes(this.selection.kind)) this.selection = null;
    if (mode === 'walls' && this.selection && !['edge', 'vertex', 'opening'].includes(this.selection.kind)) this.selection = null;
    if (mode === 'rooms' && this.selection && this.selection.kind !== 'room') this.selection = null;
    for (const b of document.querySelectorAll('[data-mode]')) b.classList.toggle('active', b.dataset.mode === mode);
    const hints = {
      furniture: 'Kliknij mebel, aby go zaznaczyć, przeciągnij, aby przesunąć. Shift/Ctrl + klik zaznacza kilka (np. do scalenia). R obrót o 15°, strzałki = 1 cm, Del = usuń, H = ukryj. Alt wyłącza przyciąganie.',
      walls: 'Przeciągaj narożniki (kropki), aby poprawić obrys. Kliknij ścianę, aby zmienić jej długość lub przesunąć ją. Drzwi i okna przeciągaj wzdłuż ściany.',
      rooms: 'Przeciągnij pokój, aby ułożyć mieszkanie. Obrót i dokładna pozycja w panelu po prawej.',
      measure: 'Miarka: kliknij dwa punkty (podłoga, mebel, ściana). Przeciąganie obraca widok. Esc czyści pomiary.',
    };
    this.el.hint.textContent = hints[mode] || '';
    if (this.project) this.refresh();
  }

  setView(view) {
    const prev = this.view;
    this.view = view;
    this.controls3d.enabled = view !== 'top';
    this.controlsTop.enabled = view === 'top';
    this.controls3d.autoRotate = view === 'model';
    this.controls3d.autoRotateSpeed = 1.2;
    if (!this.autoRotateBound) {
      this.autoRotateBound = true;
      this.controls3d.addEventListener('start', () => { this.controls3d.autoRotate = false; });
    }
    if (this.project && (prev === 'model') !== (view === 'model')) this.refresh();
    for (const b of document.querySelectorAll('[data-view]')) b.classList.toggle('active', b.dataset.view === view);
    this.resize();
  }

  // ======================= nakładki (uchwyty, wymiary, miarka) =======================
  clearOverlay() {
    this.overlay.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.isCSS2DObject && o.element) o.element.remove();
    });
    this.overlay.clear();
  }

  roomOverlayGroup(room) {
    const g = new THREE.Group();
    const t = room.transform;
    g.position.set(t.x, 0, t.z);
    g.rotation.y = t.rot;
    this.overlay.add(g);
    return g;
  }

  label(text, cls, pos, parent) {
    const el = document.createElement('div');
    el.className = 'label3d ' + (cls || '');
    el.textContent = text;
    const o = new CSS2DObject(el);
    o.position.copy(pos);
    parent.add(o);
    return o;
  }

  updateOverlay() {
    this.invalidate();
    this.clearOverlay();
    if (!this.project) return;
    const handleGeo = new THREE.SphereGeometry(0.07, 16, 12);
    // tryb ścian: uchwyty narożników + długości ścian
    if (this.mode === 'walls') {
      for (const room of this.project.rooms) {
        const g = this.roomOverlayGroup(room);
        room.outline.forEach((p, i) => {
          const sel = this.selection && this.selection.kind === 'vertex' && this.selection.roomId === room.id && this.selection.index === i;
          const m = new THREE.Mesh(handleGeo, new THREE.MeshBasicMaterial({ color: sel ? 0xffd400 : 0x00a0ff, depthTest: false }));
          m.renderOrder = 10;
          m.position.set(p[0], 0.02, p[1]);
          m.userData = { kind: 'vertex', roomId: room.id, index: i };
          g.add(m);
          const e = edgeOf(room.outline, i);
          const mid = new THREE.Vector3((e.a[0] + e.b[0]) / 2 + e.inward[0] * 0.25, 0.05, (e.a[1] + e.b[1]) / 2 + e.inward[1] * 0.25);
          this.label(fmtCm(e.length), 'measure', mid, g);
        });
      }
    }
    // niezeskanowane miejsca (kontrola skanu)
    if (this.showHoles && this.checkResults) {
      for (const { room, res } of this.checkResults) {
        if (!res.holes.length || !this.project.rooms.includes(room)) continue;
        const g = this.roomOverlayGroup(room);
        const geo = new THREE.PlaneGeometry(res.cell * 0.9, res.cell * 0.9);
        geo.rotateX(-Math.PI / 2);
        const im = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: 0xff3030, transparent: true, opacity: 0.5, depthWrite: false }), res.holes.length);
        const m = new THREE.Matrix4();
        res.holes.forEach((h, i) => { m.makeTranslation(h[0], 0.02, h[1]); im.setMatrixAt(i, m); });
        im.renderOrder = 8;
        g.add(im);
      }
    }
    // zaznaczony mebel: odległości do przeszkód
    const s = this.selection;
    if (s && s.kind === 'furniture' && this.mode === 'furniture') {
      const found = findFurniture(this.project, s.id);
      if (found && !found.f.hidden) {
        const g = this.roomOverlayGroup(found.room);
        // strzałka: o który mebel pyta „Co to jest?” (albo wskazany z kontroli skanu)
        if (!found.f.verified || this.guideId === found.f.id || this.mergePick) {
          const top = new THREE.Vector3(found.f.x, (found.f.y || 0) + found.f.h + 0.05, found.f.z);
          this.label('', 'guide-arrow', top, g).element.innerHTML = '<span>⬇</span>';
        }
        for (const c of computeClearances(found.room, found.f)) {
          const y = Math.min(found.f.h, 0.3) + (found.f.y || 0);
          const a = new THREE.Vector3(c.from[0], y, c.from[1]), b = new THREE.Vector3(c.to[0], y, c.to[1]);
          const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), new THREE.LineDashedMaterial({ color: c.dist < 0.05 ? 0xd93838 : 0x1e8a4a, dashSize: 0.05, gapSize: 0.03, depthTest: false }));
          line.computeLineDistances();
          line.renderOrder = 9;
          g.add(line);
          if (c.dist > 0.005) this.label(fmtCm(c.dist), 'clear' + (c.dist < 0.6 ? ' tight' : ''), a.clone().lerp(b, 0.5), g);
        }
      }
    }
    // miarka
    if (this.measure.length) {
      const mat = new THREE.LineBasicMaterial({ color: 0xffd400, depthTest: false });
      for (let i = 0; i < this.measure.length; i++) {
        const p = this.measure[i];
        const dot = new THREE.Mesh(new THREE.SphereGeometry(0.03, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffd400, depthTest: false }));
        dot.renderOrder = 11;
        dot.position.copy(p);
        this.overlay.add(dot);
        if (i % 2 === 1) {
          const a = this.measure[i - 1];
          const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, p]), mat);
          l.renderOrder = 11;
          this.overlay.add(l);
          const d = a.distanceTo(p);
          const dxz = Math.hypot(a.x - p.x, a.z - p.z);
          const txt = Math.abs(a.y - p.y) > 0.02 ? `${fmtCm(d)} (poziomo ${fmtCm(dxz)})` : fmtCm(d);
          this.label(txt, 'measure', a.clone().lerp(p, 0.5), this.overlay);
        }
      }
    }
  }

  // ======================= wskaźnik =======================
  setPointer(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    if (this.dirty) { this.scene.updateMatrixWorld(); this.camera.updateMatrixWorld(); } // scena przebudowana, ale jeszcze nienarysowana
    this.pointer = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
  }

  hitObjects(objs) {
    const hits = this.raycaster.intersectObjects(objs, false);
    return hits.length ? hits[0] : null;
  }

  floorHit() {
    const p = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(this.floorPlane, p) ? p : null;
  }

  overlayHandles() {
    const out = [];
    this.overlay.traverse((o) => { if (o.userData && o.userData.kind === 'vertex') out.push(o); });
    return out;
  }

  onPointerDown(e) {
    if (e.button !== 0 || !this.project || this.matchCam || e.isPrimary === false) return;
    // najpierw zatwierdź wpisywaną wartość — dla mebla, którego dotyczy, a nie dla właśnie klikniętego
    if (this.el.props.contains(document.activeElement)) document.activeElement.blur();
    this.setPointer(e);
    this.down = { id: e.pointerId, tol: e.pointerType === 'mouse' ? 3 : 9, x: e.clientX, y: e.clientY, moved: false, handled: false };
    const mode = this.mode;
    if (mode === 'measure') return; // punkt stawia dopiero klik (onPointerUp) — przeciąganie obraca widok
    if (mode === 'furniture') {
      const hit = this.hitObjects(this.view3d.getPickables(['furniture', 'camera']));
      if (hit && hit.object.userData.kind === 'camera') {
        this.select({ kind: 'camera', id: hit.object.userData.id });
        this.stopControls(e);
        return;
      }
      if (hit) {
        const { id, roomId } = hit.object.userData;
        const room = this.room(roomId);
        const f = room.furniture.find((x) => x.id === id);
        if (this.mergePick && this.mergePick !== id) {
          this.finishMergePick(id);
          this.stopControls(e);
          return;
        }
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          this.toggleExtra(id);
          this.stopControls(e);
          return;
        }
        if (!this.selection || (this.selection.id !== id && !this.extra.has(id))) this.select({ kind: 'furniture', id });
        else if (this.extra.has(id)) { this.extra.delete(id); this.extra.add(this.selection.id); this.select({ kind: 'furniture', id }, { keepExtra: true }); }
        const fp = this.floorHit();
        if (fp) {
          const local = worldToRoom(room, [fp.x, fp.z]);
          this.drag = { type: 'furniture', id, roomId, off: [f.x - local[0], f.z - local[1]], start: { x: f.x, z: f.z } };
        }
        this.stopControls(e);
      }
      return;
    }
    if (mode === 'walls') {
      const h = this.hitObjects(this.overlayHandles());
      if (h) {
        const { roomId, index } = h.object.userData;
        this.select({ kind: 'vertex', roomId, index });
        this.drag = { type: 'vertex', roomId, index, base: roomShape(this.room(roomId)) };
        this.stopControls(e);
        return;
      }
      const hit = this.hitObjects(this.view3d.getPickables(['opening', 'wall']));
      if (hit && hit.object.userData.kind === 'opening' && this.doorPick) {
        const { roomId, id } = hit.object.userData;
        const dp = this.doorPick;
        if (roomId === dp.roomId) { this.toast('Wybierz drzwi w INNYM pokoju.', true); this.stopControls(e); return; }
        this.doorPick = null;
        if (linkDoors(this.project, dp.roomId, dp.id, roomId, id, dp.wall)) {
          this.selection = { kind: 'opening', roomId: dp.roomId, id: dp.id };
          this.commit();
          this.setMode('walls');
          this.frameAll();
          this.toast(`Połączono: ${this.room(dp.roomId).name} ↔ ${this.room(roomId).name}`);
        }
        this.stopControls(e);
        return;
      }
      if (hit && hit.object.userData.kind === 'opening') {
        const { roomId, id } = hit.object.userData;
        const room = this.room(roomId);
        const op = room.openings.find((o) => o.id === id);
        this.select({ kind: 'opening', roomId, id });
        const fp = this.floorHit();
        if (fp && op) {
          const e2 = edgeOf(room.outline, op.edge);
          const t = projectT(worldToRoom(room, [fp.x, fp.z]), e2.a, e2.b) * e2.length;
          this.drag = { type: 'opening', roomId, id, grab: t - op.offset };
        }
        this.stopControls(e);
        return;
      }
      if (hit && hit.object.userData.kind === 'wall') {
        this.select({ kind: 'edge', roomId: hit.object.userData.roomId, index: hit.object.userData.index });
        this.stopControls(e);
      }
      return;
    }
    if (mode === 'rooms') {
      const hit = this.hitObjects(this.view3d.getPickables(['floor', 'wall', 'furniture', 'opening']));
      if (hit) {
        const roomId = hit.object.userData.roomId;
        if (!this.selection || this.selection.roomId !== roomId) this.select({ kind: 'room', roomId });
        const fp = this.floorHit();
        const room = this.room(roomId);
        if (fp) this.drag = { type: 'room', roomId, startHit: [fp.x, fp.z], startT: { ...room.transform } };
        this.stopControls(e);
      }
    }
  }

  stopControls() {
    this.activeControls.enabled = false;
    if (this.down) this.down.handled = true;
  }

  onPointerMove(e) {
    if (!this.down || e.pointerId !== this.down.id) return;
    if (Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) > this.down.tol) this.down.moved = true;
    if (!this.drag || !this.down.moved) return;
    this.setPointer(e);
    const fp = this.floorHit();
    if (!fp) return;
    const d = this.drag;
    const room = this.room(d.roomId);
    if (d.type === 'furniture') {
      const f = room.furniture.find((x) => x.id === d.id);
      const local = worldToRoom(room, [fp.x, fp.z]);
      f.x = local[0] + d.off[0];
      f.z = local[1] + d.off[1];
      if (mountOf(f) === 'wall' && !e.altKey) {
        // mebel wiszący przykleja się tyłem do najbliższej ściany
        const a = attachToWall(room, f, 0.6);
        if (a) Object.assign(f, a);
      } else if (this.opts.snap && !e.altKey) {
        const s = snapToWalls(room, f, 0.06);
        if (s) { f.x = s.x; f.z = s.z; }
      }
      d.changed = true;
      this.view3d.updateFurnitureTransform(f);
      this.liveConflicts(room);
      this.updateOverlay();
      this.renderPropsIfIdle();
    } else if (d.type === 'vertex') {
      const local = worldToRoom(room, [fp.x, fp.z]);
      let p = [Math.round(local[0] * 100) / 100, Math.round(local[1] * 100) / 100];
      // przyciąganie do osi sąsiednich narożników (zachowanie kątów prostych)
      if (!e.altKey) {
        const n = room.outline.length;
        for (const j of [(d.index - 1 + n) % n, (d.index + 1) % n]) {
          const q = room.outline[j];
          if (Math.abs(p[0] - q[0]) < 0.04) p[0] = q[0];
          if (Math.abs(p[1] - q[1]) < 0.04) p[1] = q[1];
        }
      }
      reshapeRoom(room, room.outline.map((q, i) => (i === d.index ? p : q)), d.base);
      d.changed = true;
      this.refresh();
    } else if (d.type === 'opening') {
      const op = room.openings.find((o) => o.id === d.id);
      const e2 = edgeOf(room.outline, op.edge);
      const t = projectT(worldToRoom(room, [fp.x, fp.z]), e2.a, e2.b) * e2.length;
      op.offset = Math.max(0, Math.min(e2.length - op.width, Math.round((t - d.grab) * 100) / 100));
      d.changed = true;
      this.refresh();
    } else if (d.type === 'room') {
      room.transform.x = Math.round((d.startT.x + fp.x - d.startHit[0]) * 100) / 100;
      room.transform.z = Math.round((d.startT.z + fp.z - d.startHit[1]) * 100) / 100;
      d.changed = true;
      const g = this.view3d.roomGroups.get(room.id);
      if (g) g.position.set(room.transform.x, 0, room.transform.z);
      this.invalidate();
      this.renderPropsIfIdle();
    }
  }

  liveConflicts(room) {
    this.invalidate();
    for (const f of room.furniture) this.conflicts.delete(f.id);
    for (const [id, list] of computeConflicts(room)) this.conflicts.set(id, list);
    this.view3d.setOptions({ conflicts: this.conflicts });
    this.view3d.applyHighlights();
  }

  addMeasurePoint(e) {
    this.setPointer(e);
    const hit = this.hitObjects(this.view3d.getPickables());
    const p = hit ? hit.point.clone() : this.floorHit();
    if (!p) return;
    if (this.measure.length >= 6 && this.measure.length % 2 === 0) this.measure = [];
    this.measure.push(p);
    this.updateOverlay();
  }

  onPointerUp(e, cancelled = false) {
    if (!this.down || e.pointerId !== this.down.id) return;
    const wasClick = !cancelled && !this.down.moved && !this.down.handled;
    this.down = null;
    this.activeControls.enabled = true;
    const d = this.drag;
    this.drag = null;
    if (d && d.changed) {
      if (d.type === 'furniture') this.maybeReparent(d.id);
      this.commit();
      return;
    }
    if (wasClick && this.mode === 'measure') {
      if (e.target === this.renderer.domElement) this.addMeasurePoint(e);
      return;
    }
    if (wasClick && !d && e.target === this.renderer.domElement) {
      // klik w pustą przestrzeń -> odznacz
      if (this.selection) this.select(null);
    }
  }

  onDoubleClick(e) {
    if (!this.project || this.matchCam || this.mode === 'measure') return;
    this.setPointer(e);
    const hit = this.hitObjects(this.view3d.getPickables(['furniture', 'floor']));
    if (hit) this.focusOn(hit.point);
  }

  focusOn(p) {
    const ctl = this.activeControls;
    const delta = new THREE.Vector3(p.x, 0, p.z).sub(new THREE.Vector3(ctl.target.x, 0, ctl.target.z));
    ctl.target.add(delta);
    this.camera.position.add(delta);
  }

  /** Mebel przeciągnięty do innego pokoju zmienia przynależność. */
  maybeReparent(id) {
    const found = findFurniture(this.project, id);
    if (!found) return;
    const { room, f } = found;
    const w = roomToWorld(room, [f.x, f.z]);
    if (roomContainsWorldPoint(room, w)) return;
    const target = this.project.rooms.find((r) => r !== room && roomContainsWorldPoint(r, w));
    if (!target) return;
    const local = worldToRoom(target, w);
    f.x = local[0];
    f.z = local[1];
    f.rot = normalizeAngle((f.rot || 0) + (room.transform.rot - target.transform.rot));
    room.furniture.splice(room.furniture.indexOf(f), 1);
    target.furniture.push(f);
    this.toast(`„${f.name}” przeniesiono do: ${target.name}`);
  }

  // ======================= operacje =======================
  updateFurniture(id, patch, { commit = true } = {}) {
    const found = findFurniture(this.project, id);
    if (!found) return;
    Object.assign(found.f, patch);
    if (commit) this.commit();
  }

  rotateSelected(deltaRad) {
    const s = this.selected();
    if (!s || !s.f) return;
    s.f.rot = normalizeAngle((s.f.rot || 0) + deltaRad);
    this.commit();
  }

  /** Przesunięcie strzałkami: „w górę” to zawsze w głąb ekranu, także po obróceniu widoku 3D. */
  nudgeSelected(sx, sz) {
    const s = this.selected();
    if (!s || !s.room) return false;
    const kind = this.selection.kind;
    if (kind === 'opening') {
      if (!sx) return false;
      const L = edgeOf(s.room.outline, s.op.edge).length;
      s.op.offset = Math.max(0, Math.min(Math.max(0, L - s.op.width), s.op.offset + sx));
      this.softCommit();
      return true;
    }
    const az = this.view === 'top' ? 0 : Math.round(this.controls3d.getAzimuthalAngle() / (Math.PI / 2)) * (Math.PI / 2);
    const turn = (x, z, a) => [x * Math.cos(a) + z * Math.sin(a), -x * Math.sin(a) + z * Math.cos(a)];
    const w = turn(sx, sz, az);
    if (kind === 'room') { s.room.transform.x += w[0]; s.room.transform.z += w[1]; this.softCommit(); return true; }
    const [dx, dz] = turn(w[0], w[1], -s.room.transform.rot);
    if (kind === 'furniture') { s.f.x += dx; s.f.z += dz; }
    else if (kind === 'vertex') reshapeRoom(s.room, s.room.outline.map((p, i) => (i === this.selection.index ? [p[0] + dx, p[1] + dz] : p)));
    else return false;
    this.softCommit();
    return true;
  }

  deleteSelected() {
    const s = this.selection;
    if (!s) return;
    if (s.kind === 'camera') {
      this.project.cameras = (this.project.cameras || []).filter((c) => c.id !== s.id);
      this.selection = null;
      this.commit();
      this.toast('Usunięto zdjęcie (Ctrl+Z cofa)');
      return;
    }
    if (s.kind === 'furniture') {
      const ids = this.selectedFurnitureIds();
      if (ids.length > 1) {
        for (const room of this.project.rooms) room.furniture = room.furniture.filter((f) => !ids.includes(f.id));
        this.extra.clear();
        this.toast(`Usunięto ${ids.length} mebli (Ctrl+Z cofa)`);
        this.selection = null;
        this.commit();
        return;
      }
      const found = findFurniture(this.project, s.id);
      if (!found) return;
      found.room.furniture = found.room.furniture.filter((f) => f.id !== s.id);
      this.toast(`Usunięto „${found.f.name}” (Ctrl+Z cofa)`);
    } else if (s.kind === 'opening') {
      removeOpening(this.project, s.roomId, s.id);
    } else if (s.kind === 'vertex') {
      const room = this.room(s.roomId);
      if (room.outline.length <= 3) return this.toast('Pomieszczenie musi mieć co najmniej 3 narożniki.', true);
      removeRoomVertex(room, s.index);
    } else if (s.kind === 'room') {
      const room = this.room(s.roomId);
      if (!confirm(`Usunąć pokój „${room.name}” razem z meblami?`)) return;
      removeRoom(this.project, s.roomId);
    } else {
      return;
    }
    this.selection = null;
    this.commit();
  }

  splitSelectedEdge() {
    const s = this.selection;
    if (!s || s.kind !== 'edge') return;
    const room = this.room(s.roomId);
    splitRoomEdge(room, s.index);
    this.selection = { kind: 'vertex', roomId: room.id, index: s.index + 1 };
    this.commit();
    this.toast('Dodano narożnik — przeciągnij go na miejsce.');
  }

  duplicateSelected() {
    const s = this.selected();
    if (!s || !s.f) return;
    const copy = duplicateFurniture(s.room, s.f);
    this.selection = { kind: 'furniture', id: copy.id };
    this.commit();
  }

  /** Pokój, w którym dodawać nowe elementy. */
  targetRoom() {
    const s = this.selection;
    if (s && s.roomId) return this.room(s.roomId);
    if (s && s.kind === 'furniture') { const f = findFurniture(this.project, s.id); if (f) return f.room; }
    const t = this.activeControls.target;
    return this.project.rooms.find((r) => roomContainsWorldPoint(r, [t.x, t.z])) || this.project.rooms[0];
  }

  addFurniture(tpl) {
    let room = this.targetRoom();
    if (!room) {
      room = createRoom({ name: 'Pokój 1' });
      this.project.rooms.push(room);
    }
    const t = this.activeControls.target;
    let pos = worldToRoom(room, [t.x, t.z]);
    if (!roomContainsWorldPoint(room, [t.x, t.z])) pos = polygonCentroid(room.outline);
    const f = createFurniture({ ...tpl, name: tpl.name || typeName(tpl.type), x: pos[0], z: pos[1], verified: true });
    if (f.mount === 'wall') { const a = attachToWall(room, f, 20); if (a) Object.assign(f, a); }
    room.furniture.push(f);
    this.selection = { kind: 'furniture', id: f.id };
    if (this.mode !== 'furniture') this.setMode('furniture');
    this.commit();
    this.toast(`Dodano: ${f.name} — przeciągnij go na miejsce.`);
  }

  addOpening(type) {
    const s = this.selection;
    let room, edge;
    if (s && s.kind === 'edge') { room = this.room(s.roomId); edge = s.index; }
    else if (s && s.kind === 'opening') { room = this.room(s.roomId); edge = room.openings.find((o) => o.id === s.id).edge; }
    else {
      this.setMode('walls');
      this.toast('Najpierw kliknij ścianę, na której mają być ' + (type === 'door' ? 'drzwi.' : 'okno.'));
      return;
    }
    const e = edgeOf(room.outline, edge);
    const op = createOpening({ type, edge });
    op.width = Math.min(op.width, Math.max(0.3, e.length - 0.1));
    op.offset = Math.max(0, (e.length - op.width) / 2);
    room.openings.push(op);
    this.selection = { kind: 'opening', roomId: room.id, id: op.id };
    this.commit();
  }

  addRoom() {
    let maxX = -Infinity, minZ = Infinity;
    for (const r of this.project.rooms) for (const p of r.outline) {
      const w = roomToWorld(r, p);
      maxX = Math.max(maxX, w[0]);
      minZ = Math.min(minZ, w[1]);
    }
    const room = createRoom({ name: `Pokój ${this.project.rooms.length + 1}`, outline: [[0, 0], [3.5, 0], [3.5, 3], [0, 3]], transform: { x: isFinite(maxX) ? maxX + 0.5 : 0, z: isFinite(minZ) ? minZ : 0, rot: 0 } });
    this.project.rooms.push(room);
    this.selection = { kind: 'room', roomId: room.id };
    this.setMode('rooms');
    this.commit();
    this.frameAll();
  }

  // ======================= zdjęcia i kamery =======================
  showPhoto(mediaId) {
    const m = (this.project.media || {})[mediaId];
    if (!m) return;
    const lb = document.getElementById('lightbox');
    lb.querySelector('img').src = m.data;
    lb.hidden = false;
  }

  /** Zdjęcie pomieszczenia → kamera w bieżącym widoku 3D → tryb dopasowania do zdjęcia. */
  async addCameraPhoto(file) {
    try {
      const img = await loadImageFile(file, 2000);
      const mediaId = addMedia(this.project, img.data, img);
      if (this.view === 'top') this.setView('3d');
      const n = (this.project.cameras || []).length + 1;
      const cam = createCamera({
        name: `Zdjęcie ${n}`,
        mediaId,
        pos: this.persp.position.toArray(),
        target: this.controls3d.target.toArray(),
        fov: 55,
        aspect: img.w / img.h,
      });
      if (!this.project.cameras) this.project.cameras = [];
      this.project.cameras.push(cam);
      this.selection = { kind: 'camera', id: cam.id };
      this.commit();
      this.enterMatch(cam);
      this.toast('Ustaw widok tak, żeby makieta pokryła się ze zdjęciem, i zapisz pozycję kamery.');
    } catch (e) {
      this.toast(e.message, true);
    }
  }

  enterMatch(cam) {
    this.exitMatch();
    this.matchCam = cam;
    this.matchPrev = { pos: this.persp.position.clone(), target: this.controls3d.target.clone(), fov: this.persp.fov, view: this.view };
    if (this.view !== '3d') this.setView('3d');
    this.controls3d.autoRotate = false;
    this.persp.position.set(...cam.pos);
    this.controls3d.target.set(...cam.target);
    this.persp.fov = cam.fov || 55;
    this.persp.near = 0.02;
    const media = (this.project.media || {})[cam.mediaId];
    this.el.matchPhoto.src = media ? media.data : '';
    this.el.matchPhoto.hidden = !media;
    this.el.matchUI.hidden = false;
    document.getElementById('match-fov').value = String(Math.round(this.persp.fov));
    document.getElementById('match-fov-val').textContent = `${Math.round(this.persp.fov)}°`;
    this.labelRenderer.domElement.style.display = 'none';
    this.el.hint.textContent = '';
    this.resize();
    this.refresh();
  }

  saveMatch() {
    const cam = this.matchCam;
    if (!cam) return;
    cam.pos = this.persp.position.toArray().map((v) => Math.round(v * 1000) / 1000);
    cam.target = this.controls3d.target.toArray().map((v) => Math.round(v * 1000) / 1000);
    cam.fov = Math.round(this.persp.fov * 10) / 10;
    this.exitMatch(true);
    this.commit();
    this.toast(`Zapisano pozycję kamery „${cam.name}”.`);
  }

  exitMatch(keepView = false) {
    if (!this.matchCam) return;
    const prev = this.matchPrev;
    this.matchCam = null;
    this.el.matchUI.hidden = true;
    this.el.matchPhoto.hidden = true;
    this.labelRenderer.domElement.style.display = '';
    this.persp.fov = 50;
    this.persp.near = 0.05;
    if (!keepView && prev) {
      this.persp.position.copy(prev.pos);
      this.controls3d.target.copy(prev.target);
      if (prev.view !== this.view) this.setView(prev.view);
    }
    this.setMode(this.mode);
    this.resize();
    this.refresh();
  }

  async exportAI() {
    try {
      const { exportAIPackage } = await import('./aiExport.js');
      this.toast('Przygotowuję paczkę dla AI…');
      await exportAIPackage(this);
    } catch (e) {
      console.error(e);
      this.toast('Nie udało się przygotować paczki: ' + e.message, true);
    }
  }

  // ======================= eksport / import =======================
  exportJSON(includeMesh = true) {
    const json = JSON.stringify(projectToJSON(this.project, { includeMesh }));
    download(new Blob([json], { type: 'application/json' }), `${safeName(this.project.name)}.hause.json`);
  }

  /** Model 3D (GLB) mieszkania z aktywną wersją układu. */
  async buildGLB() {
    const v = new ApartmentView({ mode: 'editor', cssLabels: false });
    v.setOptions({ wallMode: 'full', showMesh: false, showGhosts: false, showZones: false, showLabels: false, showCameras: false, conflicts: new Map() });
    v.rebuild(this.project);
    v.group.traverse((o) => {
      if (o.isMesh && o.userData && o.userData.id) {
        const found = findFurniture(this.project, o.userData.id);
        if (found) o.name = found.f.name;
      }
    });
    try {
      return await new GLTFExporter().parseAsync(v.group, { binary: true });
    } finally {
      v.dispose();
    }
  }

  async exportGLB() {
    try {
      const glb = await this.buildGLB();
      download(new Blob([glb], { type: 'model/gltf-binary' }), `${safeName(this.project.name)}.glb`);
    } catch (e) {
      this.toast('Eksport GLB nie powiódł się: ' + e.message, true);
    }
  }

  async importRoomsFromFile(file) {
    try {
      const n = importRooms(this.project, projectFromJSON(JSON.parse(await file.text())));
      this.commit();
      this.frameAll();
      this.toast(`Dołączono pokoje: ${n}. Ułóż je w trybie „Pokoje”.`);
    } catch (e) {
      this.toast('Nie udało się wczytać pliku: ' + e.message, true);
    }
  }

  // ======================= UI =======================
  initUI() {
    const $ = (id) => document.getElementById(id);
    for (const b of document.querySelectorAll('[data-mode]')) b.addEventListener('click', () => this.setMode(b.dataset.mode));
    for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => this.setView(b.dataset.view));
    $('btn-undo').addEventListener('click', () => this.undo());
    $('btn-redo').addEventListener('click', () => this.redo());
    $('btn-export-json').addEventListener('click', () => this.exportJSON(true));
    $('btn-export-json-light').addEventListener('click', () => this.exportJSON(false));
    $('btn-export-glb').addEventListener('click', () => this.exportGLB());
    $('file-import-editor').addEventListener('change', (e) => { if (e.target.files[0]) this.importRoomsFromFile(e.target.files[0]); e.target.value = ''; });
    $('file-refmodel').addEventListener('change', (e) => { if (e.target.files[0]) this.importRefModel(e.target.files[0]); e.target.value = ''; });
    $('btn-scan').addEventListener('click', () => this.onStartXR && this.onStartXR('scan', this));
    $('btn-mr').addEventListener('click', () => this.onStartXR && this.onStartXR('edit', this));
    $('btn-vr').addEventListener('click', () => this.onStartXR && this.onStartXR('vr', this));
    this.el.variants.addEventListener('click', (e) => {
      const it = e.target.closest('[data-varid]');
      if (it) {
        if (it.dataset.varid !== this.project.activeVariantId) {
          switchVariant(this.project, it.dataset.varid);
          this.selection = null; this.extra.clear();
          this.commit();
          this.toast(`Wersja: ${activeVariant(this.project).name}`);
        }
        return;
      }
      const b = e.target.closest('[data-var]');
      if (!b) return;
      const act = b.dataset.var;
      if (act === 'new') {
        const name = prompt('Nazwa nowej wersji (kopia bieżącego układu):', `Wersja ${this.project.variants.length + 1}`);
        if (name === null) return;
        createVariant(this.project, name.trim() || undefined);
        this.commit();
        this.toast('Utworzono nową wersję. Przesuwaj meble — poprzednia wersja zostaje bez zmian.');
      } else if (act === 'rename') {
        const v = activeVariant(this.project);
        const name = prompt('Nowa nazwa wersji:', v.name);
        if (name && name.trim()) { v.name = name.trim(); this.commit(); }
      } else if (act === 'del') {
        const v = activeVariant(this.project);
        if (this.project.variants.length <= 1) return this.toast('To jedyna wersja.');
        if (!confirm(`Usunąć wersję „${v.name}”?`)) return;
        deleteVariant(this.project, v.id);
        this.selection = null;
        this.commit();
      }
    });
    this.el.projectName.addEventListener('change', () => {
      this.project.name = this.el.projectName.value.trim() || 'Bez nazwy';
      this.commit();
    });

    // menu rozwijane
    const addMenu = $('menu-add');
    addMenu.innerHTML = `
      <span class="menu-title">Meble i bryły</span>
      <div class="tpl-grid">${TEMPLATES.map((t, i) => `<button data-tpl="${i}"><span class="sw" style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${typeColor(t.type)}"></span>${esc(t.name || typeName(t.type))}<span class="tpl-size">${Math.round(t.w * 100)}×${Math.round(t.d * 100)}×${Math.round(t.h * 100)}</span></button>`).join('')}</div>
      <hr><span class="menu-title">Konstrukcja</span>
      <div class="tpl-grid">
        <button data-add="door">🚪 Drzwi na zaznaczonej ścianie</button>
        <button data-add="window">🪟 Okno na zaznaczonej ścianie</button>
        <button data-add="room">🗺 Pusty pokój</button>
      </div>
      <hr><span class="menu-title">Zdjęcia</span>
      <div class="tpl-grid">
        <button data-add="campic">📷 Zdjęcie pomieszczenia (z kamerą)</button>
        <button data-add="photo">📷 Zdjęcie zaznaczonego mebla</button>
      </div>`;
    addMenu.addEventListener('click', (e) => {
      const b = e.target.closest('[data-tpl],[data-add]');
      if (!b) return;
      addMenu.classList.remove('open');
      if (b.dataset.tpl !== undefined) return this.addFurniture(TEMPLATES[+b.dataset.tpl]);
      const a = b.dataset.add;
      if (a === 'door' || a === 'window') this.addOpening(a);
      else if (a === 'room') this.addRoom();
      else if (a === 'campic') $('file-campic').click();
      else if (a === 'photo') {
        const s0 = this.selected();
        if (!s0 || !s0.f) return this.toast('Najpierw zaznacz mebel, do którego dodać zdjęcie.');
        $('file-photo').click();
      }
    });
    // zakładki lewego panelu
    this.sideTab = 'rooms';
    $('side-tabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-side]');
      if (!b) return;
      this.sideTab = b.dataset.side;
      this.renderSideTabs();
      if (this.sideTab === 'check' && !this.checkResults) this.runCheck();
    });
    // pomoc
    $('btn-help').addEventListener('click', () => { $('help').hidden = false; });
    $('help').addEventListener('click', (e) => { if (e.target.id === 'help' || e.target.closest('[data-close]')) $('help').hidden = true; });
    for (const [btn, menu] of [['btn-add', 'menu-add'], ['btn-show', 'menu-show'], ['btn-export', 'menu-export']]) {
      $(btn).addEventListener('click', (e) => {
        e.stopPropagation();
        const m = $(menu);
        const open = !m.classList.contains('open');
        document.querySelectorAll('.menu.open').forEach((x) => x.classList.remove('open'));
        m.classList.toggle('open', open);
      });
    }
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu')) document.querySelectorAll('.menu.open').forEach((x) => x.classList.remove('open'));
    });
    $('menu-export').addEventListener('click', (e) => { if (e.target.closest('button')) $('menu-export').classList.remove('open'); });
    $('menu-show').addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.opt) this.opts[t.dataset.opt] = t.checked;
      if (t.name === 'wallMode') this.opts.wallMode = t.value;
      if (t.dataset.opt === 'showMesh' && t.checked && !this.project.rooms.some((r) => r.scan && r.scan.mesh)) this.toast('Ten projekt nie zawiera siatki ze skanu.');
      this.refresh();
    });

    // klawiatura
    window.addEventListener('keydown', (e) => this.onKey(e));

    // panele (delegacja zdarzeń)
    this.el.roomList.addEventListener('click', (e) => this.onListClick(e));
    this.el.roomList.addEventListener('dblclick', (e) => {
      const it = e.target.closest('[data-fid]');
      if (!it) return;
      const obj = this.view3d.furnitureObjects.get(it.dataset.fid);
      if (obj) this.focusOn(obj.getWorldPosition(new THREE.Vector3()));
    });
    this.el.issues.addEventListener('click', (e) => {
      const it = e.target.closest('[data-fid]');
      if (it) { this.setMode('furniture'); this.select({ kind: 'furniture', id: it.dataset.fid }); }
    });
    this.el.verify.addEventListener('click', (e) => this.onVerifyClick(e));
    this.el.check.addEventListener('click', (e) => this.onCheckClick(e));
    this.el.check.addEventListener('change', (e) => this.onCheckClick(e));
    // kamery ze zdjęciami
    this.el.cameras.addEventListener('click', (e) => {
      if (e.target.closest('[data-cam-add]')) { $('file-campic').click(); return; }
      const it = e.target.closest('[data-cam]');
      if (it) { if (this.mode !== 'furniture') this.setMode('furniture'); this.select({ kind: 'camera', id: it.dataset.cam }); }
    });
    $('file-campic').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) await this.addCameraPhoto(file);
    });
    $('file-photo').addEventListener('change', async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      const s = this.selected();
      if (!s || !s.f || !files.length) return;
      for (const file of files) {
        try {
          const img = await loadImageFile(file);
          s.f.photos = s.f.photos || [];
          s.f.photos.push(addMedia(this.project, img.data, img));
        } catch (err) { this.toast(err.message, true); }
      }
      this.lastPropsKey = null;
      this.commit();
      this.toast(`Dodano zdjęcia: ${files.length}`);
    });
    $('match-opacity').addEventListener('input', (e) => { this.el.matchPhoto.style.opacity = e.target.value; });
    $('match-fov').addEventListener('input', (e) => {
      this.persp.fov = +e.target.value;
      $('match-fov-val').textContent = `${e.target.value}°`;
      this.persp.updateProjectionMatrix();
      this.invalidate();
    });
    $('match-save').addEventListener('click', () => this.saveMatch());
    $('match-cancel').addEventListener('click', () => this.exitMatch());
    $('lightbox').addEventListener('click', () => { $('lightbox').hidden = true; });
    $('btn-export-ai').addEventListener('click', () => this.exportAI());
    this.el.props.addEventListener('change', (e) => {
      this.propsChanged = true;
      const held = this.panelsHeld;
      this.holdPanels();
      this.onPropChange(e);
      if (!held) this.releasePanels(); // inaczej zwolni je puszczenie przycisku myszy
    });
    window.addEventListener('pointerdown', (e) => { if (e.target.closest && e.target.closest('.sidebar')) this.holdPanels(); }, { capture: true });
    for (const ev of ['pointerup', 'pointercancel']) window.addEventListener(ev, () => { if (this.panelsHeld) this.releasePanels(); }, { capture: true });
    window.addEventListener('blur', () => { if (this.panelsHeld) this.releasePanels(); });
    this.el.props.addEventListener('click', (e) => this.onPropClick(e));
  }

  onKey(e) {
    const help = document.getElementById('help');
    if (!help.hidden) { if (e.key === 'Escape') help.hidden = true; return; }
    if (e.key === '?' && !/^(INPUT|TEXTAREA|SELECT)$/.test((e.target.tagName || '').toUpperCase())) { help.hidden = false; return; }
    if (this.el.root.hidden) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const lightbox = document.getElementById('lightbox');
    if (!lightbox.hidden) { if (k === 'Escape') lightbox.hidden = true; return; }
    if (this.matchCam) { if (k === 'Escape') this.exitMatch(); return; }
    if (ctrl && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (ctrl && (k === 'y' || k === 'Y')) { e.preventDefault(); this.redo(); return; }
    if (ctrl && (k === 'd' || k === 'D')) { e.preventDefault(); this.duplicateSelected(); return; }
    if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); this.deleteSelected(); return; }
    if (k === 'Escape') {
      const menu = document.querySelector('.menu.open');
      if (menu) { menu.classList.remove('open'); return; }
      if (this.mergePick) { this.mergePick = null; this.setMode('furniture'); return; }
      if (this.doorPick) { this.doorPick = null; this.setMode('walls'); return; }
      this.measure = []; this.select(null); return;
    }
    if (ctrl || e.altKey) return; // skróty przeglądarki (Ctrl+R, Ctrl+1…)
    if (k === 'r' || k === 'R') { this.rotateSelected((e.shiftKey ? -1 : 1) * rad(15)); return; }
    if (k === 'h' || k === 'H') { const s = this.selected(); if (s && s.f) this.updateFurniture(s.f.id, { hidden: !s.f.hidden }); return; }
    if (k === 'v' || k === 'V') { this.setView(this.view === '3d' ? 'top' : '3d'); return; }
    if (k === 'm' || k === 'M') { this.setMode('measure'); return; }
    if (k === '1') return this.setMode('furniture');
    if (k === '2') return this.setMode('walls');
    if (k === '3') return this.setMode('rooms');
    const step = e.shiftKey ? 0.1 : 0.01;
    const arrows = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (arrows[k]) {
      if (this.nudgeSelected(...arrows[k])) e.preventDefault();
    }
  }

  renderPropsIfIdle() {
    if (this.panelsHeld) { this.panelsDirty = true; return; }
    const ae = document.activeElement;
    if (this.el.props.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName)) return;
    this.renderProps();
  }

  renderVariants() {
    const vs = ensureVariants(this.project);
    const items = vs.map((v) => {
      const n = v.id === this.project.activeVariantId ? this.project.rooms.reduce((k, r) => k + r.furniture.length, 0) : Object.values(v.furniture || {}).reduce((k, l) => k + l.length, 0);
      return `<div class="var-item ${v.id === this.project.activeVariantId ? 'active' : ''}" data-varid="${v.id}">${v.id === this.project.activeVariantId ? '●' : '○'} ${esc(v.name)}<span class="meta">${n} mebli</span></div>`;
    }).join('');
    setHTML(this.el.variants, `
      <h3>Wersje układu mebli</h3>
      <p class="hint">Każda wersja to osobne przemeblowanie tego samego mieszkania. Kliknij, aby przełączyć.</p>
      ${items}
      <div class="btns">
        <button data-var="new" class="primary" title="Kopia bieżącego układu do przemeblowania">＋ Nowa wersja (kopia)</button>
        <button data-var="rename">Zmień nazwę</button>
        <button data-var="del" class="danger" ${vs.length <= 1 ? 'disabled' : ''}>Usuń</button>
      </div>`);
  }

  renderCameras() {
    const cams = this.project.cameras || [];
    const media = this.project.media || {};
    const s = this.selection;
    const items = cams.map((c) => `
      <div class="cam-item ${s && s.kind === 'camera' && s.id === c.id ? 'selected' : ''}" data-cam="${c.id}">
        ${c.mediaId && media[c.mediaId] ? `<img src="${media[c.mediaId].data}" alt="">` : '📷'}<span>${esc(c.name)}<small>${c.source === 'quest-webxr' ? 'z gogli · dokładna pozycja' : c.source === 'quest-video' ? 'z gogli · kąt przybliżony' : 'z komputera · pozycja dopasowana'}</small></span>
      </div>`).join('');
    const furnPhotos = this.project.rooms.reduce((k, r) => k + r.furniture.reduce((m, f) => m + (f.photos || []).length, 0), 0);
    setHTML(this.el.cameras, `
      <h3>Zdjęcia pomieszczeń (${cams.length})</h3>
      ${items || '<p class="hint">Zrób zdjęcie goglami (Narzędzia → Zdjęcia) albo dodaj je tutaj i dopasuj widok — różowa kamera pokaże na makiecie, skąd je zrobiono.</p>'}
      <div class="btns"><button data-cam-add class="primary">📷 ＋ Zdjęcie pomieszczenia</button></div>
      <p class="hint">Zdjęcia mebli (${furnPhotos}) dodajesz w panelu mebla. Wszystko trafia do „Plik → Paczka dla AI”.</p>`);
  }

  renderSideTabs() {
    const unv = this.project.rooms.reduce((n, r) => n + r.furniture.filter((f) => !f.verified && !f.hidden).length, 0);
    const cams = (this.project.cameras || []).length;
    const issues = this.checkResults ? this.checkResults.reduce((n, { res }) => n + res.issues.filter((i) => i.level !== 'info').length, 0) : null;
    const verdict = this.checkResults ? (this.checkResults.some(({ res }) => res.verdict === 'error') ? 'error' : this.checkResults.some(({ res }) => res.verdict === 'warn') ? 'warn' : '') : '';
    const tabs = [
      ['rooms', '🏠', 'Pokoje', this.conflicts.size ? `<span class="count error">${this.conflicts.size}</span>` : unv ? `<span class="count">${unv}</span>` : ''],
      ['variants', '🔀', 'Wersje', `<span class="count">${ensureVariants(this.project).length}</span>`],
      ['photos', '📷', 'Zdjęcia', cams ? `<span class="count">${cams}</span>` : ''],
      ['check', '✔', 'Kontrola', issues ? `<span class="count ${verdict}">${issues}</span>` : ''],
    ];
    document.getElementById('side-tabs').innerHTML = tabs.map(([k, ic, n, c]) => `<button data-side="${k}" class="${this.sideTab === k ? 'active' : ''}" role="tab"><span class="ic">${ic}</span>${n}${c}</button>`).join('');
    for (const pane of document.querySelectorAll('#sidebar-left .pane')) pane.hidden = pane.dataset.pane !== this.sideTab;
  }

  /**
   * Panele przerysowują się dopiero po zakończeniu kliknięcia / zmiany pola: podmiana HTML w trakcie
   * „gubiła” klik w przycisk zaraz po wpisaniu wartości i przechodzenie Tabem do następnego pola.
   */
  holdPanels() {
    this.panelsHeld = true;
  }

  releasePanels() {
    setTimeout(() => {
      this.panelsHeld = false;
      if (this.panelsDirty && this.project) { this.panelsDirty = false; this.renderPanels(); }
    }, 0);
  }

  renderPanels() {
    if (this.panelsHeld) { this.panelsDirty = true; return; }
    this.renderSideTabs();
    if (this.el.check && this.project) this.renderCheck();
    this.renderVariants();
    this.renderCameras();
    this.renderRoomList();
    this.renderIssues();
    this.renderVerify();
    const ae = document.activeElement;
    const editing = !this.propsChanged && this.el.props.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName);
    this.propsChanged = false;
    if (!editing || !this.lastPropsKey || this.lastPropsKey !== this.propsKey()) this.renderProps();
  }

  propsKey() {
    const s = this.selection;
    return s ? `${s.kind}:${s.id || ''}:${s.roomId || ''}:${s.index ?? ''}` : 'none';
  }

  renderRoomList() {
    const s = this.selection;
    const html = this.project.rooms.map((room) => {
      const roomSel = s && s.kind === 'room' && s.roomId === room.id;
      const items = room.furniture.map((f) => {
        const conf = this.conflicts.get(f.id) || [];
        const hard = conf.some((c) => c.kind !== 'door');
        const badge = hard ? '<span class="badge conflict" title="Koliduje">!</span>' : conf.length ? '<span class="badge warn" title="W strefie drzwi">!</span>' : '';
        const unv = f.verified ? '' : '<span class="badge unverified" title="Do potwierdzenia">?</span>';
        const sel = (s && s.kind === 'furniture' && s.id === f.id) || this.extra.has(f.id);
        return `<div class="item ${sel ? 'selected' : ''} ${f.hidden ? 'hidden-item' : ''}" data-fid="${f.id}" title="Dwuklik: pokaż na widoku">
          <span class="sw" style="background:${esc(f.color)}"></span><span class="nm">${esc(f.name)}</span>${unv}${badge}
          <button class="eye" data-eye="${f.id}" title="${f.hidden ? 'Pokaż' : 'Ukryj (np. mebel tymczasowy)'}">${f.hidden ? '◌' : '●'}</button></div>`;
      }).join('');
      return `<div class="room-block">
        <div class="room-title ${roomSel ? 'selected' : ''}" data-rid="${room.id}"><span>${esc(room.name)}</span><span class="meta">${(Math.abs(polygonArea(room.outline))).toFixed(1)} m²</span></div>
        ${items || '<div class="item hint">brak mebli</div>'}
      </div>`;
    }).join('');
    setHTML(this.el.roomList, `<h3>Pokoje i meble</h3>${html || '<p class="hint">Brak pokoi. Zeskanuj pokój goglami (🥽 Skanuj) albo dodaj pusty pokój (＋ Dodaj → Pusty pokój).</p>'}`);
  }

  onListClick(e) {
    const eye = e.target.closest('[data-eye]');
    if (eye) {
      e.stopPropagation();
      const found = findFurniture(this.project, eye.dataset.eye);
      if (found) this.updateFurniture(found.f.id, { hidden: !found.f.hidden });
      return;
    }
    const it = e.target.closest('[data-fid]');
    if (it) {
      if (this.mergePick && this.mergePick !== it.dataset.fid) return this.finishMergePick(it.dataset.fid);
      if (this.mode !== 'furniture') this.setMode('furniture');
      if (e.shiftKey || e.ctrlKey || e.metaKey) this.toggleExtra(it.dataset.fid);
      else this.select({ kind: 'furniture', id: it.dataset.fid });
      return;
    }
    const rt = e.target.closest('[data-rid]');
    if (rt) {
      if (this.mode !== 'rooms') this.setMode('rooms');
      this.select({ kind: 'room', roomId: rt.dataset.rid });
    }
  }

  renderIssues() {
    const rows = [];
    for (const room of this.project.rooms) for (const f of room.furniture) {
      const list = this.conflicts.get(f.id);
      if (!list) continue;
      const hard = list.filter((c) => c.kind !== 'door');
      const txt = (hard.length ? hard : list).map((c) => c.label).filter((v, i, a) => a.indexOf(v) === i).join(', ');
      rows.push(`<div class="issue ${hard.length ? '' : 'warn'}" data-fid="${f.id}"><b>${esc(f.name)}</b>: ${hard.length ? 'koliduje z' : 'stoi w'} ${esc(txt)}</div>`);
    }
    setHTML(this.el.issues, rows.length ? `<h3>Problemy (${rows.length})</h3>${rows.join('')}` : '');
  }

  // ---- „dopytywanie”: potwierdzanie wykrytych przedmiotów ----
  nextUnverified() {
    for (const room of this.project.rooms) for (const f of room.furniture) if (!f.verified && !f.hidden) return { room, f };
    return null;
  }

  renderVerify() {
    const s = this.selection;
    let target = null;
    if (s && s.kind === 'furniture') {
      const found = findFurniture(this.project, s.id);
      if (found && !found.f.verified) target = found;
    }
    const total = this.project.rooms.reduce((n, r) => n + r.furniture.filter((f) => !f.verified && !f.hidden).length, 0);
    if (!total) { this.el.verify.hidden = true; return; }
    this.el.verify.hidden = false;
    if (!target) {
      this.el.verify.innerHTML = `<div class="q">Do potwierdzenia: ${total}</div><div class="note hint">Skaner wykrył przedmioty, ale nie zawsze trafnie je nazywa.</div><div class="chips"><button class="primary" data-vstart>Przejrzyj po kolei</button></div>`;
      return;
    }
    const f = target.f;
    const chips = TYPE_KEYS.map((k) => `<button data-vtype="${k}" ${k === f.type ? 'class="primary"' : ''}>${esc(FURNITURE_TYPES[k].name)}</button>`).join('');
    this.el.verify.innerHTML = `
      <div class="q">Co to jest? <span class="hint">(${total} do potwierdzenia)</span></div>
      <div class="note">Skaner: <b>${esc(f.sourceLabel || '—')}</b> · ${Math.round(f.w * 100)}×${Math.round(f.d * 100)}×${Math.round(f.h * 100)} cm</div>
      <div class="chips">${chips}</div>
      <div class="chips">
        <button data-vshape="box" ${f.shape !== 'compound' ? 'class="primary"' : ''} title="Uproszczenie do prostopadłościanu">▭ Prostopadłościan</button>
        <button data-vshape="scan" ${f.fromScan ? 'class="primary"' : ''} title="Uproszczony kształt z trójkątów skanu (np. siedzisko + oparcie)">⌓ Kształt ze skanu</button>
      </div>
      <div class="chips">
        <button data-vok>✓ Zgadza się</button>
        <button data-vmerge title="Gdy skaner podzielił jeden mebel na kilka brył">${this.mergePick ? '… wskaż drugą bryłę' : '⧉ Scal z inną bryłą'}</button>
        <button data-vhide title="Zostaje w danych, ale znika z makiety">Tymczasowy — ukryj</button>
        <button class="danger" data-vdel>To nie mebel — usuń</button>
      </div>`;
  }

  onVerifyClick(e) {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-vmerge')) { this.startMergePick(); return; }
    if (b.dataset.vshape) { this.applyShapeChoice(b.dataset.vshape); return; }
    if (b.hasAttribute('data-vstart')) {
      const n = this.nextUnverified();
      if (n) { this.setMode('furniture'); this.select({ kind: 'furniture', id: n.f.id }); }
      return;
    }
    const s = this.selected();
    if (!s || !s.f) return;
    const f = s.f;
    if (b.dataset.vtype) {
      const wasDefaultName = !f.name || f.name === typeName(f.type);
      f.type = b.dataset.vtype;
      f.color = typeColor(f.type);
      if (wasDefaultName) f.name = typeName(f.type);
      f.verified = true;
    } else if (b.hasAttribute('data-vok')) {
      f.verified = true;
    } else if (b.hasAttribute('data-vhide')) {
      f.hidden = true;
      f.verified = true;
    } else if (b.hasAttribute('data-vdel')) {
      s.room.furniture = s.room.furniture.filter((x) => x !== f);
    }
    const next = this.nextUnverified();
    this.selection = next ? { kind: 'furniture', id: next.f.id } : null;
    this.commit();
    if (next) {
      const obj = this.view3d.furnitureObjects.get(next.f.id);
      if (obj) this.focusOn(obj.getWorldPosition(new THREE.Vector3()));
    }
  }

  // ---- panel właściwości ----
  renderProps() {
    this.lastPropsKey = this.propsKey();
    const s = this.selection;
    const sel = this.selected();
    let html = '';
    const num = (key, val, step = 1, attrs = '') => `<input type="number" data-k="${key}" value="${val}" step="${step}" ${attrs}>`;
    if (s && s.kind === 'furniture' && this.extra.size) {
      const items = this.selectedFurnitureIds().map((id) => findFurniture(this.project, id)).filter(Boolean);
      html = `
        <h2>Zaznaczono: ${items.length}</h2>
        <div class="note">${items.map((it) => `${esc(it.f.name)} (${Math.round(it.f.w * 100)}×${Math.round(it.f.d * 100)}×${Math.round(it.f.h * 100)})`).join('<br>')}</div>
        <p class="note">Skaner czasem rozpoznaje jeden mebel jako kilka brył. „Scal” zastąpi je jedną bryłą, która obejmuje wszystkie zaznaczone.</p>
        <div class="btns">
          <button class="primary" data-act="merge">⧉ Scal w jeden mebel</button>
          <button data-act="clearExtra">Odznacz</button>
          <button class="danger" data-act="del">🗑 Usuń zaznaczone</button>
        </div>`;
    } else if (s && s.kind === 'camera' && sel && sel.cam) {
      const cam = sel.cam;
      const media = (this.project.media || {})[cam.mediaId];
      html = `
        <h2>📷 ${esc(cam.name)}</h2>
        ${media ? `<img class="big-photo" src="${media.data}" data-photo="${cam.mediaId}" alt="">` : ''}
        <div class="row"><span>Nazwa</span><input data-k="camName" value="${esc(cam.name)}"></div>
        <div class="row"><span>Kąt widzenia</span>${num('camFov', cam.fov, 1, 'min="15" max="120"')}</div>
        <div class="note">Pozycja: x ${cm(cam.pos[0])}, wys. ${cm(cam.pos[1])}, z ${cm(cam.pos[2])} cm. Różowy ostrosłup na makiecie pokazuje, skąd i w którą stronę zrobiono zdjęcie.</div>
        <div class="row"><span>Opis</span><textarea data-k="camNotes" placeholder="np. widok od drzwi na okno">${esc(cam.notes)}</textarea></div>
        <div class="btns">
          <button class="primary" data-act="camMatch">🎯 Dopasuj widok do zdjęcia</button>
          <button data-act="camView">👁 Pokaż z tej kamery</button>
          <button class="danger" data-act="camDel">Usuń</button>
        </div>`;
    } else if (s && s.kind === 'furniture' && sel && sel.f) {
      const f = sel.f;
      const conf = this.conflicts.get(f.id) || [];
      const clear = f.hidden ? [] : computeClearances(sel.room, f);
      const dirNames = { '+x': 'w prawo (oś szer.)', '-x': 'w lewo (oś szer.)', '+z': 'przód (oś gł.)', '-z': 'tył (oś gł.)' };
      const typeOpts = TYPE_KEYS.map((k) => `<option value="${k}" ${k === f.type ? 'selected' : ''}>${esc(FURNITURE_TYPES[k].name)}</option>`).join('');
      const shapeList = [['box', 'Prostopadłościan'], ['L', 'Kształt L'], ['cylinder', 'Walec / owal']];
      if (f.shape === 'compound') shapeList.unshift(['compound', `Złożony (${f.parts.length} bryły)`]);
      const shapeOpts = shapeList.map(([v, n]) => `<option value="${v}" ${v === f.shape ? 'selected' : ''}>${n}</option>`).join('');
      const sc = f.scanned;
      const photos = (f.photos || []).filter((id) => (this.project.media || {})[id]);
      const open = (k, def) => (this.propOpen && this.propOpen[k] !== undefined ? this.propOpen[k] : def) ? 'open' : '';
      html = `
        <h2><span class="sw" style="display:inline-block;width:14px;height:14px;border-radius:4px;background:${esc(f.color)}"></span>${esc(f.name)}</h2>
        <div class="sub">${esc(typeName(f.type))} · ${Math.round(f.w * 100)}×${Math.round(f.d * 100)}×${Math.round(f.h * 100)} cm · ${esc(sel.room.name)}${f.shape === 'compound' ? ` · złożony z ${f.parts.length} brył` : ''}${f.scanned ? '' : ' · nowy (nie ze skanu)'}</div>
        <div class="status ${conf.length ? 'bad' : 'ok'}">${conf.length ? `⚠ ${esc(conf.map((c) => (c.kind === 'furniture' ? 'koliduje z: ' : c.kind === 'wall' ? 'wystaje za ' : 'stoi w: ') + c.label).join('; '))}` : '✓ Mieści się — brak kolizji'}</div>

        <details ${open('basic', true)} data-sec="basic"><summary>📝 Podstawowe</summary><div class="body">
          <div class="row"><span>Nazwa</span><input data-k="name" value="${esc(f.name)}"></div>
          <div class="row"><span>Typ</span><select data-k="type">${typeOpts}</select></div>
          <div class="row"><span>Mocowanie</span><select data-k="mount">
            <option value="floor" ${mountOf(f) === 'floor' ? 'selected' : ''}>stoi na podłodze</option>
            <option value="wall" ${mountOf(f) === 'wall' ? 'selected' : ''}>wisi na ścianie (przykleja się)</option>
          </select></div>
          <div class="row"><span>Kształt</span><select data-k="shape">${shapeOpts}</select></div>
          <div class="btns">
            <button data-act="shapeBox" ${f.shape === 'box' ? 'class="primary"' : ''}>▭ Prostopadłościan</button>
            <button data-act="shapeScan" ${f.fromScan ? 'class="primary"' : ''} title="Uproszczony kształt z trójkątów skanu">⌓ Kształt ze skanu</button>
          </div>
        </div></details>

        <details ${open('size', true)} data-sec="size"><summary>📐 Wymiary i położenie</summary><div class="body">
          <div class="row3">
            <label>${f.shape === 'cylinder' ? 'Średnica X' : 'Szerokość'} [cm]${num('w', cm(f.w), 0.5, 'min="1"')}</label>
            <label>${f.shape === 'cylinder' ? 'Średnica Z' : 'Głębokość'} [cm]${num('d', cm(f.d), 0.5, 'min="1"')}</label>
            <label>Wysokość [cm]${num('h', cm(f.h), 0.5, 'min="1"')}</label>
          </div>
          ${f.shape === 'L' ? `<div class="row3"><label>Ramię boczne${num('aw', cm(f.aw), 0.5)}</label><label>Ramię tylne${num('ad', cm(f.ad), 0.5)}</label><label></label></div>` : ''}
          ${sc ? `<div class="note">Ze skanu: ${Math.round(sc.w * 100)}×${Math.round(sc.d * 100)}×${Math.round(sc.h * 100)} cm — popraw, mierząc miarką.</div>` : ''}
          <div class="row3" style="margin-top:6px">
            <label>X [cm]${num('x', cm(f.x), 1)}</label>
            <label>Z [cm]${num('z', cm(f.z), 1)}</label>
            <label>Nad podłogą${num('y', cm(f.y || 0), 1, 'min="0"')}</label>
          </div>
          <div class="row"><span>Obrót [°]</span>${num('rotDeg', Math.round(deg(f.rot || 0) * 10) / 10, 1)}</div>
          <div class="btns">
            <button data-act="rot" data-v="-90">⟲ 90°</button><button data-act="rot" data-v="-15">⟲ 15°</button>
            <button data-act="rot" data-v="15">⟳ 15°</button><button data-act="rot" data-v="90">⟳ 90°</button>
          </div>
          <div class="btns">
            <button data-act="alignWall" title="Obróć równolegle do najbliższej ściany">∥ Równolegle do ściany</button>
            <button data-act="snapWall" title="Dosuń do najbliższej ściany (do 30 cm)">⇥ Dosuń do ściany</button>
          </div>
          ${clear.length ? `<div class="note" style="margin-top:6px">Wolne miejsce wokół:</div><div class="clear-list">${clear.map((c) => `<span>${dirNames[c.dir]}</span><b style="color:${c.dist < 0.6 ? 'var(--danger)' : 'inherit'}">${fmtCm(c.dist)}</b>`).join('')}</div>` : ''}
        </div></details>

        <details ${open('look', true)} data-sec="look"><summary>🎨 Wygląd</summary><div class="body">
          <div class="swatches">${PALETTE.map((c) => `<button class="sw ${c.toLowerCase() === String(f.color).toLowerCase() ? 'on' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`).join('')}
            <input type="color" data-k="color" value="${esc(f.color)}" title="Własny kolor"></div>
          <div class="row" style="margin-top:8px"><span>Widoczność</span><select data-k="display">
            <option value="" ${!f.display ? 'selected' : ''}>pełny</option>
            <option value="transparent" ${f.display === 'transparent' ? 'selected' : ''}>półprzezroczysty</option>
            <option value="edges" ${f.display === 'edges' ? 'selected' : ''}>tylko krawędzie</option>
          </select></div>
          <div class="row"><span>Na makiecie</span><label><input type="checkbox" data-k="hidden" ${f.hidden ? 'checked' : ''}> ukryty (np. tymczasowy)</label></div>
        </div></details>

        ${this.refModel && hasRefModel(this.project) ? (() => {
          const cur = this.refModel.pieceOf(f.id);
          const opts = this.refModel.pieceNames().map((pc) => `<option value="${esc(pc.key)}" ${pc.key === cur ? 'selected' : ''}>${esc(pc.name)}${pc.key.endsWith('#1') ? '' : ' ' + pc.key.split('#')[1]}</option>`).join('');
          return `<details ${open('ref', true)} data-sec="ref"><summary>✨ Poprawiony model</summary><div class="body">
          <div class="row"><span>Mebel z modelu</span><select data-k="refPiece"><option value="">— brak —</option>${opts}</select></div>
          <div class="note">Realistyczny mebel z modelu jedzie razem z tą bryłą. Zmień parę, jeśli dopasowało się źle (mebel z modelu stanie tam, gdzie teraz jest bryła).</div>
        </div></details>`;
        })() : ''}

        <details ${open('photos', photos.length > 0 || !!f.link)} data-sec="photos"><summary>📷 Zdjęcia i link (${photos.length})</summary><div class="body">
          <div class="photos">${photos.map((id) => `<div class="ph"><img src="${this.project.media[id].data}" data-photo="${id}" alt=""><button data-rmphoto="${id}" title="Usuń zdjęcie">×</button></div>`).join('') || '<span class="note">Dodaj zdjęcie, żeby było wiadomo, jaki to mebel — także mebel, którego jeszcze nie ma w mieszkaniu.</span>'}</div>
          <div class="btns"><button data-act="addPhoto">📷 ＋ Dodaj zdjęcie</button></div>
          <div class="row"><span>Link</span><input data-k="link" type="url" placeholder="https://… (sklep, producent)" value="${esc(f.link || '')}"></div>
        </div></details>

        <details ${open('notes', false)} data-sec="notes"><summary>🗒 Notatki i status</summary><div class="body">
          <div class="row"><span>Potwierdzony</span><label><input type="checkbox" data-k="verified" ${f.verified ? 'checked' : ''}> typ sprawdzony</label></div>
          <textarea data-k="notes" placeholder="np. do wymiany, wymiary z instrukcji…">${esc(f.notes)}</textarea>
        </div></details>

        <div class="actions">
          <button data-act="mergePick" title="Kliknij potem drugą bryłę (albo Shift/Ctrl + klik)">⧉ Scal z…</button>
          ${f.shape === 'compound' ? '<button data-act="split">✂ Rozdziel</button>' : ''}
          <button data-act="dup">⧉ Duplikuj</button>
          ${sc ? '<button data-act="resetScan" title="Przywróć pozycję i wymiary ze skanu">↺ Jak w skanie</button>' : ''}
          <button class="danger" data-act="del">🗑 Usuń</button>
        </div>`;
    } else if (s && (s.kind === 'edge') && sel) {
      const room = sel.room;
      const e = edgeOf(room.outline, s.index);
      html = `
        <h2>Ściana ${s.index + 1} · ${esc(room.name)}</h2>
        <div class="row"><span>Długość [cm]</span>${num('edgeLen', cm(e.length), 0.5)}</div>
        <div class="note">Zmiana długości przesuwa sąsiednią ścianę (następną w kolejności).</div>
        <div class="row"><span>Przesuń o [cm]</span><input type="number" id="edge-shift" value="0" step="1"></div>
        <div class="btns"><button data-act="edgeShift">Przesuń ścianę</button><span class="note">+ na zewnątrz, − do środka</span></div>
        <div class="btns">
          <button data-act="addDoor">+ Drzwi tutaj</button>
          <button data-act="addWindow">+ Okno tutaj</button>
          <button data-act="splitEdge" title="Dodaj narożnik w połowie ściany (np. dla wnęki)">✂ Podziel ścianę</button>
        </div>`;
    } else if (s && s.kind === 'vertex' && sel) {
      const room = sel.room;
      const p = room.outline[s.index];
      html = `
        <h2>Narożnik ${s.index + 1} · ${esc(room.name)}</h2>
        <div class="row3"><label>X [cm]${num('vx', cm(p[0]), 1)}</label><label>Z [cm]${num('vz', cm(p[1]), 1)}</label><label></label></div>
        <div class="note">Przeciągaj kropkę na widoku. Przy sąsiednich narożnikach przyciąga do osi (Alt wyłącza).</div>
        <div class="btns"><button class="danger" data-act="del">Usuń narożnik</button></div>`;
    } else if (s && s.kind === 'opening' && sel && sel.op) {
      const op = sel.op;
      const swingOpts = [['in', 'do środka'], ['out', 'na zewnątrz'], ['none', 'brak / przesuwne']].map(([v, n]) => `<option value="${v}" ${op.swing === v ? 'selected' : ''}>${n}</option>`).join('');
      html = `
        <h2>${op.type === 'door' ? 'Drzwi' : 'Okno'} · ${esc(sel.room.name)}</h2>
        <div class="row"><span>Rodzaj</span><select data-k="opType"><option value="door" ${op.type === 'door' ? 'selected' : ''}>Drzwi</option><option value="window" ${op.type === 'window' ? 'selected' : ''}>Okno</option></select></div>
        <div class="sub">Ściana ${op.edge + 1}: ${Math.round(edgeOf(sel.room.outline, op.edge).length * 100)} cm. „Lewy” i „prawy” narożnik — patrząc na ścianę od środka pokoju.</div>
        <div class="row3">
          <label>Szerokość [cm]${num('opWidth', cm(op.width), 1, 'min="10"')}</label>
          <label>Wysokość [cm]${num('opHeight', cm(op.height), 1, 'min="10"')}</label>
          <label>Parapet [cm]${num('opSill', cm(op.sill || 0), 1, 'min="0"')}</label>
        </div>
        <div class="row3" style="margin-top:6px">
          <label>Od lewego narożnika${num('opOffset', cm(op.offset), 1, 'min="0"')}</label>
          <label>Od prawego narożnika${num('opOffsetEnd', cm(Math.max(0, edgeOf(sel.room.outline, op.edge).length - op.offset - op.width)), 1, 'min="0"')}</label>
          <label></label>
        </div>
        <div class="btns">
          <button data-act="opPlace" data-v="left">⇤ Do lewego</button>
          <button data-act="opPlace" data-v="center">Na środek</button>
          <button data-act="opPlace" data-v="right">Do prawego ⇥</button>
        </div>
        ${op.type === 'door' ? `<div class="row"><span>Otwierane</span><select data-k="opSwing">${swingOpts}</select></div>` : ''}
        ${op.type === 'door' ? `
        <h3>Prowadzą do pokoju</h3>
        ${op.link && this.room(op.link.roomId)
          ? `<div class="note">Połączone z: <b>${esc(this.room(op.link.roomId).name)}</b> (ściana ${Math.round((op.link.wall ?? 0.12) * 100)} cm)</div>
             <div class="btns"><button data-act="relinkDoor" title="Ustaw ten pokój ponownie naprzeciw połączonych drzwi">↻ Wyrównaj ponownie</button><button data-act="unlinkDoor">Odłącz</button></div>`
          : `<div class="row"><span>Grubość ściany</span><input type="number" id="link-wall" value="12" step="1" min="0"></div>
             <div class="btns"><button class="primary" data-act="linkDoor">🔗 Połącz z drzwiami innego pokoju</button></div>
             <div class="note">Potem kliknij drzwi w drugim pokoju — tamten pokój ustawi się po drugiej stronie ściany. Zbędne drzwi (np. otwarte skrzydło rozpoznane jako drugie drzwi) usuń przyciskiem „Usuń”.</div>`}` : ''}
        <div class="btns"><button class="danger" data-act="del">Usuń</button></div>`;
    } else if (s && s.kind === 'room' && sel) {
      const room = sel.room;
      const t = room.transform;
      html = `
        <h2>${esc(room.name)}</h2>
        <div class="row"><span>Nazwa</span><input data-k="roomName" value="${esc(room.name)}"></div>
        <div class="row"><span>Wysokość [cm]</span>${num('roomHeight', cm(room.height), 1)}</div>
        <div class="note">Powierzchnia: ${Math.abs(polygonArea(room.outline)).toFixed(2)} m² · źródło: ${esc(room.scan && room.scan.source)}</div>
        <h3>Położenie w mieszkaniu</h3>
        <div class="row3">
          <label>X [cm]${num('rtx', cm(t.x), 1)}</label>
          <label>Z [cm]${num('rtz', cm(t.z), 1)}</label>
          <label>Obrót [°]${num('rtrot', Math.round(deg(t.rot) * 10) / 10, 0.5)}</label>
        </div>
        <div class="btns">
          <button data-act="roomRot" data-v="-90">⟲ 90°</button><button data-act="roomRot" data-v="-1">⟲ 1°</button>
          <button data-act="roomRot" data-v="1">⟳ 1°</button><button data-act="roomRot" data-v="90">⟳ 90°</button>
        </div>
        <div class="btns"><button class="danger" data-act="del">Usuń pokój</button></div>`;
    } else {
      const rooms = this.project.rooms.length;
      const furn = this.project.rooms.reduce((n, r) => n + r.furniture.length, 0);
      const unv = this.project.rooms.reduce((n, r) => n + r.furniture.filter((f) => !f.verified && !f.hidden).length, 0);
      html = `
        <h2>${esc(this.project.name)}</h2>
        <div class="sub">${rooms} pok. · ${furn} mebli · wersja: ${esc(activeVariant(this.project).name)}</div>
        <div class="status ${this.conflicts.size ? 'bad' : 'ok'}">${this.conflicts.size ? `⚠ ${this.conflicts.size} mebli z kolizją — lista w zakładce „Pokoje”` : '✓ Brak kolizji'}</div>
        <div class="card welcome">
          <b>Co dalej?</b>
          <ol>
            ${rooms ? '' : '<li><b>🥽 Skanuj</b> pokój goglami (albo ＋ Dodaj → Pusty pokój).</li>'}
            ${unv ? `<li>Potwierdź typy mebli: <b>„Co to jest?”</b> u góry po lewej (${unv}).</li>` : ''}
            <li>Kliknij mebel na widoku albo na liście, żeby go edytować; przeciągnij, żeby przesunąć.</li>
            <li>Popraw skan w trybie <b>🧱 Ściany</b> i sprawdź zakładkę <b>✔ Kontrola</b>.</li>
            <li>Przemebluj w nowej <b>wersji</b> (zakładka 🔀 Wersje) — także w goglach: <b>🥽 W mieszkaniu</b> albo <b>🥽 VR</b>.</li>
            <li>Dodaj zdjęcia i wyeksportuj <b>💾 Plik → Paczka dla AI</b>.</li>
          </ol>
          <button data-act="help">❓ Pomoc i skróty klawiszowe</button>
        </div>
        ${this.refModelCard()}`;
    }
    const ae = document.activeElement;
    const focus = this.el.props.contains(ae) ? ae.dataset.k : null;
    this.el.props.innerHTML = `<div class="props">${html}</div>`;
    const back = focus && this.el.props.querySelector(`[data-k="${focus}"]`);
    if (back) {
      back.focus({ preventScroll: true });
      if (back.tagName === 'INPUT' && back.type !== 'checkbox' && back.type !== 'color') back.select();
    }
  }

  refModelCard() {
    const p = this.project;
    if (!hasRefModel(p)) {
      return `<div class="card"><b>✨ Poprawiony model (GLB)</b>
        <p class="note">Masz już dokładny, teksturowany model zrobiony z „Paczki dla AI”? Wczytaj go — zobaczysz go na makiecie, na spacerze i w goglach nałożony na prawdziwy pokój. Meble z modelu przesuwasz jak bryły.</p>
        <label class="button">📂 Wczytaj model .glb…<input type="file" accept=".glb,model/gltf-binary" data-reffile hidden></label></div>`;
    }
    const st = refSettings(p);
    const m = p.models[st.modelId];
    const rm = this.refModel;
    const bound = rm ? rm.pieceList.filter((pc) => st.bind[pc.key]).length : 0;
    const o = st.offset;
    const sel = (v, n) => `<option value="${v}" ${st.show === v ? 'selected' : ''}>${n}</option>`;
    const lk = (k) => [['solid', 'pełne'], ['transparent', 'półprzezroczyste'], ['off', 'ukryte']].map(([v, n]) => `<option value="${v}" ${st.model[k] === v ? 'selected' : ''}>${n}</option>`).join('');
    return `<div class="card"><b>✨ Poprawiony model</b>
      <div class="sub">${esc(m.name)} · ${(m.size / 1048576).toFixed(1)} MB${rm ? ` · ${rm.pieceList.length} mebli, ${bound} połączonych z bryłami` : ' · wczytywanie…'}</div>
      <div class="row"><span>Pokazuj</span><select data-k="refShow">${sel('model', 'model (bryły niewidoczne)')}${sel('both', 'model + krawędzie brył')}${sel('boxes', 'tylko bryły')}</select></div>
      <div class="row"><span>Ściany, podłoga, sufit</span><select data-k="refRoom">${lk('room')}</select></div>
      <div class="row"><span>Meble</span><select data-k="refFurn">${lk('furn')}</select></div>
      <div class="note">Dotyczy PC, makiety i spaceru. W trybie „W mieszkaniu” w goglach ustawiasz to osobno (zakładka Widok). W trybach „Ściany” i „Pokoje” zawsze widać bryły. Kliknij mebel z modelu, żeby go przesunąć.</div>
      <details data-sec="refOffset" ${this.propOpen && this.propOpen.refOffset ? 'open' : ''}><summary>Przesunięcie modelu</summary><div class="body">
        <div class="row3"><label>X [cm]<input type="number" data-k="refX" value="${cm(o.x)}" step="1"></label><label>Z [cm]<input type="number" data-k="refZ" value="${cm(o.z)}" step="1"></label><label>Obrót [°]<input type="number" data-k="refRot" value="${Math.round(deg(o.rot) * 10) / 10}" step="0.5"></label></div>
        <div class="row"><span>Wysokość [cm]</span><input type="number" data-k="refY" value="${cm(o.y)}" step="1"></div>
        <div class="note">Model z paczki AI leży zwykle dokładnie na projekcie (0). Zmieniaj tylko, gdy jest przesunięty.</div>
      </div></details>
      <div class="btns">
        <button data-act="refRebind" title="Dopasuj meble z modelu do brył od nowa">↻ Połącz meble od nowa</button>
        <label class="button">📂 Inny plik…<input type="file" accept=".glb,model/gltf-binary" data-reffile hidden></label>
        <button class="danger" data-act="refRemove">Usuń model</button>
      </div></div>`;
  }

  onRefChange(k, v) {
    const st = refSettings(this.project);
    const n = parseFloat(String(v).replace(',', '.'));
    if (k === 'refShow') st.show = v;
    else if (k === 'refRoom') st.model.room = v;
    else if (k === 'refFurn') st.model.furn = v;
    else if (!isFinite(n)) return;
    else if (k === 'refX') st.offset.x = n / 100;
    else if (k === 'refZ') st.offset.z = n / 100;
    else if (k === 'refY') st.offset.y = n / 100;
    else if (k === 'refRot') st.offset.rot = (n * Math.PI) / 180;
    this.lastPropsKey = null;
    this.commit();
  }

  onPropChange(e) {
    const t = e.target;
    if (t.matches('[data-reffile]')) { if (t.files[0]) this.importRefModel(t.files[0]); t.value = ''; return; }
    const k = t.dataset.k;
    if (!k) return;
    if (/^ref(Show|Room|Furn|X|Z|Y|Rot)$/.test(k)) { this.onRefChange(k, t.value); return; }
    const s = this.selection;
    const sel = this.selected();
    if (!sel) return;
    const v = t.type === 'checkbox' ? t.checked : t.value;
    const m = (x) => { const n = parseFloat(String(x).replace(',', '.')); return isFinite(n) ? n / 100 : null; };
    if (s.kind === 'camera') {
      const cam = sel.cam;
      if (k === 'camName') cam.name = String(v).trim() || cam.name;
      if (k === 'camFov') { const n = parseFloat(v); if (isFinite(n)) cam.fov = Math.min(120, Math.max(15, n)); }
      if (k === 'camNotes') cam.notes = v;
      this.lastPropsKey = null;
      this.commit();
      return;
    }
    if (s.kind === 'furniture' && k === 'refPiece') {
      if (this.refModel) bindPiece(this.project, this.refModel, t.value, sel.f.id);
      this.lastPropsKey = null;
      this.commit();
      return;
    }
    if (s.kind === 'furniture') {
      const f = sel.f;
      switch (k) {
        case 'name': f.name = String(v).trim() || typeName(f.type); break;
        case 'type': { const def = !f.name || f.name === typeName(f.type); f.type = v; f.color = typeColor(v); if (def) f.name = typeName(v); f.verified = true; break; }
        case 'shape':
          if (v === 'compound') break;
          if (f.shape === 'compound') delete f.parts;
          f.shape = v;
          if (v === 'L') { f.aw = f.aw || Math.min(0.9, f.w / 2); f.ad = f.ad || Math.min(0.9, f.d / 2); }
          if (v === 'cylinder') { f.d = f.w; }
          break;
        case 'w': case 'd': case 'h': { const n = m(v); if (n && n > 0) resizeFurniture(f, k, n); break; }
        case 'aw': case 'ad': { const n = m(v); if (n && n > 0) f[k] = n; break; }
        case 'x': case 'z': { const n = m(v); if (n !== null) f[k] = n; break; }
        case 'y': { const n = m(v); if (n !== null) f.y = Math.max(0, n); break; }
        case 'rotDeg': { const n = parseFloat(v); if (isFinite(n)) f.rot = normalizeAngle(rad(n)); break; }
        case 'color': f.color = v; break;
        case 'hidden': f.hidden = v; break;
        case 'verified': f.verified = v; break;
        case 'notes': f.notes = v; break;
        case 'link': f.link = String(v).trim(); break;
        case 'mount':
          f.mount = v;
          if (v === 'wall') { const a = attachToWall(sel.room, f, 2); if (a) Object.assign(f, a); if (!f.y) f.y = 1.2; } else f.y = 0;
          break;
        case 'display': f.display = v || undefined; break;
        default: return;
      }
    } else if (s.kind === 'edge') {
      if (k === 'edgeLen') {
        const n = m(v);
        if (n && n > 0.05) reshapeRoom(sel.room, setEdgeLength(sel.room.outline, s.index, n));
      }
    } else if (s.kind === 'vertex') {
      const n = m(v);
      if (n !== null) reshapeRoom(sel.room, sel.room.outline.map((p, i) => (i !== s.index ? p : k === 'vx' ? [n, p[1]] : [p[0], n])));
    } else if (s.kind === 'opening') {
      const op = sel.op;
      const n = m(v);
      if (k === 'opType') { op.type = v; if (v === 'window') { unlinkDoor(this.project, sel.room.id, op.id); op.swing = 'none'; if (!op.sill) op.sill = 0.85; } else { op.sill = 0; op.swing = 'in'; } }
      else if (k === 'opSwing') op.swing = v;
      else if (n !== null) {
        if (k === 'opOffset') op.offset = Math.max(0, n);
        if (k === 'opOffsetEnd') op.offset = Math.max(0, edgeOf(sel.room.outline, op.edge).length - op.width - n);
        if (k === 'opWidth' && n > 0.1) op.width = n;
        if (k === 'opHeight' && n > 0.1) op.height = n;
        if (k === 'opSill') op.sill = Math.max(0, n);
        const L = edgeOf(sel.room.outline, op.edge).length;
        op.width = Math.min(op.width, L);
        op.offset = Math.max(0, Math.min(L - op.width, op.offset));
      }
    } else if (s.kind === 'room') {
      const room = sel.room;
      if (k === 'roomName') room.name = String(v).trim() || 'Pokój';
      else if (k === 'roomHeight') { const n = m(v); if (n && n > 1.5) room.height = n; }
      else if (k === 'rtx') { const n = m(v); if (n !== null) room.transform.x = n; }
      else if (k === 'rtz') { const n = m(v); if (n !== null) room.transform.z = n; }
      else if (k === 'rtrot') { const n = parseFloat(v); if (isFinite(n)) room.transform.rot = normalizeAngle(rad(n)); }
    }
    this.lastPropsKey = null;
    this.commit();
  }

  onPropClick(e) {
    const sum = e.target.closest('details > summary');
    if (sum) {
      const d = sum.parentElement;
      this.propOpen = this.propOpen || {};
      this.propOpen[d.dataset.sec] = !d.open; // stan po kliknięciu
      return;
    }
    const sw = e.target.closest('[data-color]');
    if (sw) { const s0 = this.selected(); if (s0 && s0.f) { s0.f.color = sw.dataset.color; this.lastPropsKey = null; this.commit(); } return; }
    if (e.target.closest('[data-act="help"]')) { document.getElementById('help').hidden = false; return; }
    const ph = e.target.closest('[data-photo]');
    if (ph) { this.showPhoto(ph.dataset.photo); return; }
    const rm = e.target.closest('[data-rmphoto]');
    if (rm) {
      const s0 = this.selected();
      if (s0 && s0.f) { s0.f.photos = (s0.f.photos || []).filter((id) => id !== rm.dataset.rmphoto); this.lastPropsKey = null; this.commit(); }
      return;
    }
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'refRebind' && this.refModel) {
      const st = refSettings(this.project);
      this.refModel.setOffset(st.offset);
      const r = this.refModel.autoBind(this.project, st);
      this.lastPropsKey = null;
      this.commit();
      this.toast(`Połączono ${r.matched} mebli z bryłami${r.created ? `, ${r.created} nowych brył` : ''}.`);
      return;
    }
    if (act === 'refRemove') {
      if (!confirm('Usunąć poprawiony model z projektu? Bryły zostają.')) return;
      removeRefModel(this.project);
      this.refModel = null;
      this.lastPropsKey = null;
      this.commit();
      return;
    }
    const s = this.selection;
    const sel = this.selected();
    if (!sel) return;
    switch (act) {
      case 'rot': this.rotateSelected(rad(+b.dataset.v)); break;
      case 'alignWall': sel.f.rot = alignRotationToNearestWall(sel.room, sel.f); this.commit(); break;
      case 'snapWall': {
        const r = snapToWalls(sel.room, sel.f, 0.3);
        if (r) { sel.f.x = r.x; sel.f.z = r.z; this.commit(); } else this.toast('Brak równoległej ściany w odległości do 30 cm. Najpierw użyj „Równolegle do ściany”.');
        break;
      }
      case 'dup': this.duplicateSelected(); break;
      case 'merge': this.mergeSelected(); break;
      case 'mergePick': this.startMergePick(); break;
      case 'addPhoto': document.getElementById('file-photo').click(); break;
      case 'opPlace': {
        const op = sel.op;
        const L = edgeOf(sel.room.outline, op.edge).length;
        op.offset = b.dataset.v === 'left' ? 0 : b.dataset.v === 'right' ? Math.max(0, L - op.width) : Math.max(0, (L - op.width) / 2);
        this.lastPropsKey = null;
        this.commit();
        break;
      }
      case 'camMatch': this.enterMatch(sel.cam); break;
      case 'camView': {
        const cam = sel.cam;
        if (this.view !== '3d') this.setView('3d');
        this.persp.position.set(...cam.pos);
        this.controls3d.target.set(...cam.target);
        this.persp.fov = cam.fov;
        this.persp.updateProjectionMatrix();
        this.invalidate();
        this.toast('Widok z kamery. Obróć myszą, aby wyjść z tego ujęcia.');
        break;
      }
      case 'camDel': this.deleteSelected(); break;
      case 'shapeBox': this.applyShapeChoice('box'); break;
      case 'shapeScan': this.applyShapeChoice('scan'); break;
      case 'linkDoor': this.startDoorPick(); break;
      case 'unlinkDoor': unlinkDoor(this.project, sel.room.id, sel.op.id); this.commit(); break;
      case 'relinkDoor': {
        const l = sel.op.link;
        if (l) { linkDoors(this.project, l.roomId, l.openingId, sel.room.id, sel.op.id, l.wall ?? 0.12); this.commit(); }
        break;
      }
      case 'split': {
        const parts = splitFurniture(this.project, sel.f.id);
        if (parts.length) { this.selection = { kind: 'furniture', id: parts[0].id }; this.commit(); this.toast(`Rozdzielono na ${parts.length} bryły.`); }
        break;
      }
      case 'clearExtra': this.extra.clear(); this.refresh(); break;
      case 'resetScan': resetToScan(sel.f); this.commit(); break;
      case 'del': this.deleteSelected(); break;
      case 'edgeShift': {
        const n = parseFloat(document.getElementById('edge-shift').value);
        if (isFinite(n) && n !== 0) { reshapeRoom(sel.room, moveEdge(sel.room.outline, s.index, n / 100)); this.commit(); }
        break;
      }
      case 'addDoor': this.addOpening('door'); break;
      case 'addWindow': this.addOpening('window'); break;
      case 'splitEdge': this.splitSelectedEdge(); break;
      case 'roomRot': {
        // obrót wokół środka pokoju
        const room = sel.room;
        const c = polygonCentroid(room.outline);
        const before = roomToWorld(room, c);
        room.transform.rot = normalizeAngle(room.transform.rot + rad(+b.dataset.v));
        const after = roomToWorld(room, c);
        room.transform.x += before[0] - after[0];
        room.transform.z += before[1] - after[1];
        this.commit();
        break;
      }
      default: break;
    }
  }
}

export { localToWorld, worldToLocal, snapshotScanned };
