// Wypalone światło w poprawionym modelu (GLB): mapy światła, odbicia i miękkie krawędzie wycinanek.
// Model może przynieść gotowe oświetlenie policzone w programie 3D (np. Cycles):
//  • materials[i].extensions.MOZ_lightmap = { index, texCoord, intensity } — mapa światła (mnożona przez kolor),
//  • materials[i].extras.hauseGloss = 0..1 + scenes[n].extras.hauseEnv = nr tekstury (panorama 360°) — odbicia,
// GLTFLoader ich nie zna, więc dokładamy je po wczytaniu. Dzięki temu gogle niczego nie liczą na żywo.

/**
 * Uzupełnia materiały wczytanego modelu. THREE przekazywane z zewnątrz (łatwe testy bez przeglądarki).
 * Zwraca { lit, glossy } — ile materiałów dostało mapę światła i odbicia.
 */
export async function applyBakedLight(gltf, THREE) {
  const { parser, scene } = gltf;
  const json = parser.json || {};
  const defs = json.materials || [];
  const sceneDef = (json.scenes || [])[json.scene || 0] || {};
  const materials = new Set();
  scene.traverse((o) => { if (o.isMesh) for (const m of [].concat(o.material)) if (m) materials.add(m); });

  const texture = async (index) => {
    if (!Number.isInteger(index) || !(json.textures || [])[index]) return null;
    try { return await parser.getDependency('texture', index); } catch (e) { console.warn('Tekstura światła', index, e); return null; }
  };

  let env = null;
  const envIndex = sceneDef.extras && sceneDef.extras.hauseEnv;
  const result = { lit: 0, glossy: 0 };
  for (const mat of materials) {
    if (mat.alphaTest > 0 && !mat.transparent) mat.alphaToCoverage = true; // igły, wycinanki: bez migotania krawędzi w goglach
    if (mat.map) mat.map.anisotropy = Math.max(4, mat.map.anisotropy || 1); // podłoga i dywan ostre także pod małym kątem
    const assoc = parser.associations.get(mat);
    const def = assoc && defs[assoc.materials];
    if (!def) continue;
    const lm = def.extensions && def.extensions.MOZ_lightmap;
    if (lm) {
      const tex = await texture(lm.index);
      if (tex) {
        tex.channel = lm.texCoord === undefined ? 1 : lm.texCoord;
        tex.colorSpace = THREE.SRGBColorSpace;
        mat.lightMap = tex;
        // shader dzieli mapę światła przez π — tutaj 1.0 ma znaczyć „kolor bez zmian”
        mat.lightMapIntensity = (lm.intensity === undefined ? 1 : lm.intensity) * Math.PI;
        mat.needsUpdate = true;
        result.lit++;
      }
    }
    const gloss = Number(def.extras && def.extras.hauseGloss) || 0;
    if (gloss > 0 && mat.isMeshBasicMaterial) {
      if (!env && (env = await texture(envIndex))) {
        env.mapping = THREE.EquirectangularReflectionMapping;
        env.colorSpace = THREE.SRGBColorSpace;
        env.needsUpdate = true;
      }
      if (env) {
        mat.envMap = env;
        mat.combine = THREE.AddOperation;
        mat.reflectivity = Math.min(1, gloss);
        mat.needsUpdate = true;
        result.glossy++;
      }
    }
  }
  return result;
}
