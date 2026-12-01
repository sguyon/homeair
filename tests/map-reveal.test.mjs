import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
let reveal;
try { reveal=require('../static/map-reveal.js'); } catch (error) { if(error.code!=='MODULE_NOT_FOUND') throw error; }

test('the reveal zooms into 3D once, holds for roads and air, then returns gently flat',()=>{
  assert.ok(reveal,'native map reveal module is missing');
  const city=reveal.frame(0,0),block=reveal.frame(0,1),roads=reveal.frame(1,1),air=reveal.frame(2,.35),flat=reveal.frame(2,1);
  assert.equal(city.pitch,0);
  assert.ok(block.pitch>=50 && block.zoom>14 && block.buildings>.9);
  assert.equal(roads.zoom,block.zoom);assert.equal(roads.pitch,block.pitch);assert.equal(roads.bearing,block.bearing);
  for(let i=0;i<=20;i++) {
    const pose=reveal.frame(0,i/20),previous=reveal.frame(0,Math.max(0,i-1)/20);
    assert.ok(pose.zoom>=previous.zoom,'the approach must not reverse zoom');
  }
  assert.ok(air.air>.8 && air.pitch>=45);
  assert.equal(air.zoom,block.zoom);assert.equal(air.pitch,block.pitch);assert.equal(air.bearing,block.bearing);
  assert.equal(flat.pitch,0);assert.equal(flat.bearing,0);assert.equal(flat.buildings,0);assert.equal(flat.air,0);
});

test('an adaptive flat scale stays continuous through approach, inspection and landing',()=>{
  const flatZoom=12.2;
  assert.equal(reveal.frame(0,0).zoom,13);
  assert.equal(reveal.frame(2,1).zoom,13);
  assert.equal(reveal.frame(0,0,flatZoom).zoom,flatZoom);
  assert.equal(reveal.frame(2,1,flatZoom).zoom,flatZoom);
  assert.deepEqual(reveal.frame(0,1,flatZoom),reveal.frame(1,0,flatZoom));
  assert.deepEqual(reveal.frame(1,1,flatZoom),reveal.frame(2,0,flatZoom));
  assert.equal(reveal.frame(1,.5,flatZoom).zoom,14.15);
  for(let i=1;i<=100;i++) {
    const progress=i/100,previous=(i-1)/100;
    assert.ok(reveal.frame(0,progress,flatZoom).zoom>=reveal.frame(0,previous,flatZoom).zoom);
    assert.ok(reveal.frame(2,progress,flatZoom).zoom<=reveal.frame(2,previous,flatZoom).zoom);
  }
});

test('the short phone inspection keeps the distant source and selected dot together during the 3D hold',()=>{
  const center=[-73.99,40.76], home=[-73.9855,40.758];
  const west=[-74.0001,40.7581], flat=12.7;
  const phone=reveal.inspectionZoom(center,[home,west],366,295);
  assert.ok(phone>flat && phone<14.15);
  assert.equal(reveal.frame(0,1,flat,phone).zoom,phone);
  assert.equal(reveal.frame(1,1,flat,phone).zoom,phone);
  assert.equal(reveal.frame(2,.5,flat,phone).zoom,phone);
  assert.equal(reveal.frame(2,1,flat,phone).zoom,flat);
  assert.ok(reveal.inspectionZoom(center,[home,west],680,480)>phone);
});

test('close road geometry keeps the full inspection zoom while foreground points constrain it',()=>{
  const center=[-73.95,40.72];
  assert.equal(reveal.inspectionZoom(center,[center,[-73.949,40.719]],366,295),14.15);
  const nearCamera=reveal.inspectionZoom(center,[[-73.95,40.712]],366,295);
  const farCamera=reveal.inspectionZoom(center,[[-73.95,40.728]],366,295);
  assert.ok(nearCamera<farCamera);
});

test('particle emission uses only actual included road geometry and available wind/model conditions',()=>{
  assert.ok(reveal,'native map reveal module is missing');
  const line=[[-73.95,40.72],[-73.94,40.72]];
  const sources=[{on:true,lines:[line],kind:'reach',reach_m:500},{on:false,lines:[line],kind:'reach',reach_m:500},
    {on:true,lines:[line],kind:null,reach_m:500}];
  assert.deepEqual(reveal.emissions(sources,null,60),[]);
  assert.deepEqual(reveal.emissions(sources,NaN,60),[]);
  const points=reveal.emissions(sources,135,60);
  assert.equal(points.length,60);
  assert.ok(points.every(p=>p.lon>=-73.95 && p.lon<=-73.94 && p.lat===40.72 && p.reach===500));
  assert.deepEqual(reveal.emissions(sources.filter(s=>!s.on||!s.kind),135,60),[]);
});

test('particle travel follows meteorological downwind without extending the rule reach',()=>{
  assert.ok(reveal,'native map reveal module is missing');
  const p={lon:0,lat:0,seed:.2,reach:500,kind:'reach'};
  const east=reveal.particle(p,270,2),west=reveal.particle(p,90,2),north=reveal.particle(p,180,2);
  assert.ok(east.east>0 && Math.abs(east.north)<1e-6);
  assert.ok(west.east<0 && Math.abs(west.north)<1e-6);
  assert.ok(north.north>0 && Math.abs(north.east)<1e-6);
  assert.ok(Math.hypot(east.east,east.north)<=p.reach);
  const calm=reveal.particle({...p,kind:'near'},270,2);
  assert.equal(calm.east,0);assert.equal(calm.north,0);
});

const day={mode:'day',reach_m:500};
const scenarioSource=(name,lines,on=true,illustration=day)=>({name,on,lines,illustration});
test('a distant highway illustrates its calm range without including unsupported or daytime-only roads',()=>{
  const north=line=>[[[-.001,line],[.001,line]]];
  const source=(name,lat,illustration)=>scenarioSource(name,north(lat),true,illustration);
  const result=reveal.illustrativeScenario([0,0],[source('Unknown',.001,null),
    source('Beyond daytime range',.007,{mode:'day',reach_m:500}),
    source('Distant highway',.008,{mode:'calm',reach_m:2000})]);
  assert.equal(result?.mode,'calm');
  assert.equal(result.sourceIndex,2);assert.equal(result.wind,0);
  assert.equal(result.reach_m,2000);
  assert.deepEqual(result.roads.map(r=>[r.index,r.reach_m,r.reaching]),[[2,2000,true]]);
});

test('illustrative wind is FROM the chosen road for cardinal and diagonal source positions',()=>{
  for(const [lon,lat,bearing] of [[.001,0,90],[-.001,0,270],[0,.001,0],[0,-.001,180],[.001,.001,45],[-.001,.001,315],[.001,-.001,135],[-.001,-.001,225]]) {
    const line=lon===0?[[lon-.0001,lat],[lon+.0001,lat]]:lat===0?[[lon,lat-.0001],[lon,lat+.0001]]:[[lon,lat],[lon*2,lat*2]];
    const result=reveal.illustrativeScenario([0,0],[scenarioSource('Road',[line])]);
    assert.ok(Math.abs(result.wind-bearing)<1e-9,`${lon},${lat} must give FROM ${bearing}`);
    assert.equal(result.sourceIndex,0);assert.equal(result.roads[0].reaching,true);
  }
});

test('the nearest segment interior determines one scene wind while off roads stay excluded',()=>{
  const result=reveal.illustrativeScenario([0,0],[scenarioSource('Off',[[[.00001,-.001],[.00001,.001]]],false),
    scenarioSource('East',[[[.002,-.01],[.002,.01]]]),scenarioSource('West',[[[-.004,-.01],[-.004,.01]]])]);
  assert.equal(result.sourceIndex,1);assert.equal(result.wind,90);
  assert.ok(Math.abs(result.distance_m-222.2)<1e-9);
  assert.deepEqual(result.roads.map(r=>[r.index,r.reaching,r.toward_home]),[[1,true,true]]);
});

test('geometry beyond its supported range does not invent an example',()=>{
  assert.equal(reveal.illustrativeScenario([0,0],[scenarioSource('North',[[[-.001,.008],[.001,.008]]])]),null);
});

test('invalid illustrative inputs and unusable geometry do not invent wind',()=>{
  const valid=[scenarioSource('Road',[[[.001,0],[.002,0]]])];
  for(const home of [null,[],[NaN,0],[0,Infinity],[181,0],[0,90],['0',0]])assert.equal(reveal.illustrativeScenario(home,valid),null);
  for(const reach of [undefined,null,0,-1,NaN,Infinity,'500'])
    assert.equal(reveal.illustrativeScenario([0,0],[{...valid[0],illustration:{mode:'day',reach_m:reach}}]),null);
  for(const sources of [null,[],[{}],[scenarioSource('',[[[.001,0],[.002,0]]])],[scenarioSource('Bad',[[[.001,0],null,[.002,0]]])],
    [scenarioSource('Point',[[[.001,0],[.001,0]]])],[scenarioSource('Off',[[[.001,0],[.002,0]]],false)],
    [scenarioSource('Unknown',[[[.001,0],[.002,0]]],true,null)]])
    assert.equal(reveal.illustrativeScenario([0,0],sources),null);
});

test('a selected point exactly on the closest source has no uniquely justified illustrative wind',()=>{
  assert.equal(reveal.illustrativeScenario([0,0],[scenarioSource('Crossing',[[[-.001,0],[.001,0]]])]),null);
});

test('illustrative selection is deterministic on ties and does not mutate geometry or source flags',()=>{
  const sources=[scenarioSource('First',[[[.001,-.001],[.001,.001]]]),scenarioSource('Second',[[[-.001,-.001],[-.001,.001]]])];
  const original=structuredClone(sources),home=[0,0],point=[...home];
  const result=reveal.illustrativeScenario(home,sources);
  assert.equal(result.sourceIndex,0);assert.equal(result.wind,90);
  assert.deepEqual(sources,original);assert.deepEqual(home,point);
  assert.deepEqual(reveal.illustrativeScenario(home,sources),result);
});
