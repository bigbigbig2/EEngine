import test from "node:test";
import assert from "node:assert/strict";
// The actual loader preserves scalar volume declaration, independently of optional
// glTF map used for approximate optical thickness. This is not a test of texture consumption.
import {parseGltfMaterial} from "../../.test-dist/loaders/gltf/gltfMaterials.js";
import {materialOpticalMedium} from "../../.test-dist/material/StandardMaterial.js";
import {giSecondaryOpticsWords} from "../../.test-dist/shaders/gi/gi_secondary_dielectric.js";
test("positive glTF volume scalar cannot be erased by a local zero thickness texel",()=>{
 const source=(thicknessFactor)=>parseGltfMaterial({name:"volume-declaration",extensions:{KHR_materials_transmission:{transmissionFactor:.9},KHR_materials_volume:{thicknessFactor,thicknessTexture:{index:0}}}},[]);
 const optics=mat=>{const m=materialOpticalMedium(mat);return {sigmaA:m.absorptionSigmaA,ior:m.ior,transmission:mat.transmission_factor,minSlabThicknessM:m.thicknessFactor};};
 const solid=optics(source(.25)),thin=optics(source(0));assert.equal(giSecondaryOpticsWords(solid)[5],.25);assert.equal(giSecondaryOpticsWords(thin)[5],0);
});
