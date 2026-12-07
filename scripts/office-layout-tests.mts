import assert from 'node:assert/strict';
import {officeDeskGrid,npcRestroomDelay} from '../dashboard/src/components/office/officeLayout.js';
for(let count=0;count<=100;count++){
  const grid=officeDeskGrid(count),seen=new Set<string>();
  for(let index=0;index<count;index++){
    const {row,column}=grid.slot(index);
    const key=`${row}:${column}`;
    assert.ok(!seen.has(key));seen.add(key);
    assert.ok(row<grid.rows);
    assert.ok(column<(row<2?grid.columns:grid.columns+1));
    const rightEdge=3.2+column*grid.stepX+1.25;
    assert.ok(grid.width-rightEdge>=1-1e-9,'every desk keeps a walking aisle inside room bounds');
    if(row<2)assert.ok(grid.width-rightEdge>=3.4-1e-9,'first rows reserve the refreshment strip');
  }
}
const grid=officeDeskGrid(18);
assert.deepEqual(grid.slot(15),{column:5,row:2},'third row reclaims sixth column');
assert.ok(grid.width<2.8+5*4.2+4.8,'workroom is narrower than the former five-column layout');
for(const random of [0,.5,1]){
  const trip=25,oldCycle=42+random*44+trip;
  assert.equal(npcRestroomDelay(42,44,trip,random)+trip,2*oldCycle,'full NPC visit interval doubles');
}
console.log('PASS: 0–100 workstation slots, third-row extra column, compact workroom, refreshment clearance, 50% NPC visit cadence');
