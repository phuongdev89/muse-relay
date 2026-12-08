import assert from 'node:assert/strict';
import {officeDeskGrid,npcRestroomDelay} from '../dashboard/src/components/office/officeLayout.js';
for(let count=0;count<=100;count++){
  const grid=officeDeskGrid(count),seen=new Set<string>();
  for(let index=0;index<count;index++){
    const {row,column}=grid.slot(index);
    const key=`${row}:${column}`;
    assert.ok(!seen.has(key));seen.add(key);
    assert.ok(row<grid.rows);
    assert.ok(column<grid.columns);
    const rightEdge=2.8+column*grid.stepX+1.25;
    assert.ok(grid.width-rightEdge>=1-1e-9,'every desk keeps a walking aisle inside room bounds');
  }
}
const grid=officeDeskGrid(15);
assert.deepEqual(grid.slot(14),{column:2,row:3},'15 staff fill four compact rows');
assert.ok(grid.width<16.5,'15 workstations fit without a vacant refreshment strip');
for(const random of [0,.5,1]){
  const trip=25,oldCycle=42+random*44+trip;
  assert.equal(npcRestroomDelay(42,44,trip,random)+trip,2*oldCycle,'full NPC visit interval doubles');
}
console.log('PASS: 0–100 workstation slots, compact 15-agent workroom, aisle clearance, 50% NPC visit cadence');
