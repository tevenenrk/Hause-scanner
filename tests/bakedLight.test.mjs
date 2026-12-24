import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBakedLight } from '../src/bakedLight.js';

const THREE = { SRGBColorSpace: 'srgb', EquirectangularReflectionMapping: 303, AddOperation: 2 };
const mesh = (material) => ({ isMesh: true, material });
function fake(json, mats) {
  const loaded = [];
  return {
    loaded,
    scene: { traverse: (cb) => mats.forEach((m) => cb(mesh(m))) },
    parser: {
      json,
      associations: new Map(mats.map((m, i) => [m, { materials: i }])),
      getDependency: async (type, i) => { loaded.push(i); if (json.textures[i].bad) throw new Error('zepsuta'); return json.textures[i]; },
    },
  };
}

test('mapa światła: kanał UV, jasność ×π i wspólna tekstura', async () => {
  const mats = [{ isMeshBasicMaterial: true }, { isMeshBasicMaterial: true }, {}];
  const g = fake({
    textures: [{}, {}], scenes: [{}],
    materials: [{ extensions: { MOZ_lightmap: { index: 1, texCoord: 1, intensity: 1.6 } } }, { extensions: { MOZ_lightmap: { index: 1 } } }, {}],
  }, mats);
  const r = await applyBakedLight(g, THREE);
  assert.deepEqual(r, { lit: 2, glossy: 0 });
  assert.equal(mats[0].lightMap, mats[1].lightMap);
  assert.equal(mats[0].lightMap.channel, 1);
  assert.equal(mats[0].lightMap.colorSpace, 'srgb');
  assert.ok(Math.abs(mats[0].lightMapIntensity - 1.6 * Math.PI) < 1e-9);
  assert.ok(Math.abs(mats[1].lightMapIntensity - Math.PI) < 1e-9);
  assert.equal(mats[2].lightMap, undefined);
});

test('odbicia tylko dla błyszczących materiałów, wycinanki z miękką krawędzią', async () => {
  const mats = [{ isMeshBasicMaterial: true }, { isMeshBasicMaterial: true, alphaTest: 0.4, map: {} }];
  const g = fake({ textures: [{}], scenes: [{ extras: { hauseEnv: 0 } }], materials: [{ extras: { hauseGloss: 0.2 } }, {}] }, mats);
  const r = await applyBakedLight(g, THREE);
  assert.deepEqual(r, { lit: 0, glossy: 1 });
  assert.equal(mats[0].reflectivity, 0.2);
  assert.equal(mats[0].envMap.mapping, 303);
  assert.equal(mats[1].envMap, undefined);
  assert.equal(mats[1].alphaToCoverage, true);
  assert.equal(mats[1].map.anisotropy, 4);
});

test('zwykły model i uszkodzona mapa światła nie psują wczytywania', async () => {
  const mats = [{}, { isMeshBasicMaterial: true }];
  const g = fake({ textures: [{ bad: true }], materials: [{ extensions: { MOZ_lightmap: { index: 0 } } }, { extras: { hauseGloss: 0.3 } }] }, mats);
  const warn = console.warn; console.warn = () => {};
  try { assert.deepEqual(await applyBakedLight(g, THREE), { lit: 0, glossy: 0 }); } finally { console.warn = warn; }
  assert.equal(mats[0].lightMap, undefined);
});
