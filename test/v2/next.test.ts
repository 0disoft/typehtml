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

import {applyPatch,mergeEdits} from '../../src/v2/index.ts';
test('interleaved repeats survive edits and row deletion conflicts preserve identity',async()=>{
 const g=await defineForm({...base,fields:{...base.fields,notes:{type:'array',items:{type:'string'}}}});
 const entries=[{key:'notes',value:'a'},{key:'qty',value:'2'},{key:'notes',value:'b'}];
 expect(applyPatch(g.plans.save!,{revision:'1',entries},'1',[{op:'set',name:'notes',values:['c','c']}]).map(e=>e.value)).toEqual(['c','c','2']);
 const a={revision:'1',entries:[{key:'items{QQ}.id',value:'A'},{key:'items{QQ}.qty',value:'1'}]};
 const b={...a,entries:[a.entries[0]!,{key:'items{QQ}.qty',value:'2'}]};
 expect(mergeEdits(a,b,{revision:'2',entries:[]}).entries).toEqual(b.entries);
});
