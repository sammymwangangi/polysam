import test from 'node:test';
import assert from 'node:assert/strict';
import { researchEntryGate } from '../src/researchEntryGate.js';
test('default off preserves existing behavior',()=>assert.equal(researchEntryGate(.89,0).allowed,true));
test('research floor rejects lower all-in prices',()=>assert.equal(researchEntryGate(.929,.93).allowed,false));
test('research floor accepts exact boundary and higher executable prices',()=>{
  assert.equal(researchEntryGate(.93,.93).allowed,true);assert.equal(researchEntryGate(.945,.93).allowed,true);
});
test('fees are already in the supplied execution price; no raw ask substitution',()=>{
  assert.equal(researchEntryGate(.929,.93).allowed,false);assert.equal(researchEntryGate(.934,.93).allowed,true);
});
test('invalid executable prices fail closed when research is enabled',()=>{
  for(const price of [NaN,Infinity,0,-1,1])assert.equal(researchEntryGate(price,.93).allowed,false);
});
test('invalid thresholds cannot silently enable trading',()=>assert.throws(()=>researchEntryGate(.94,1)));
