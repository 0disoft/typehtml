import {test,expect} from 'bun:test';
import {starter} from '../../src/v2/starter.ts';
import {defineForm} from '../../src/v2/index.ts';
const base={format:'typehtml-form/3',id:'purchase',fields:{qty:{type:'integer',required:true,minimum:1}},actions:{save:{path:'/save',output:'opaque'}}} as const;
test('v2 starter has a portable source of truth and optional request fixtures',async()=>{
 for(const runtime of ['bun','node'] as const){
 const files=starter(runtime,true,true);
 expect(JSON.parse(files['package.json']).scripts.dev).toBe(runtime+' server.mjs');
 expect((await defineForm(JSON.parse(files['form.json']))).plans.send).toBeDefined();
 expect(files['app.mjs']).not.toContain('typehtml/v1');
 expect(starter(runtime,false,false)).not.toHaveProperty('submit.mjs');
 }
});
