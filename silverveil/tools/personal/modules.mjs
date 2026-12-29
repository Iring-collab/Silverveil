// Inventory static imports with the Node parser without executing the application.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isBuiltin} from 'node:module';
import vm from 'node:vm';
const base=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
const rel=p=>path.relative(base,p).split(path.sep).join('/');
function trace(dir,entry){
  const included=new Set(),seen=new Set(),missing=new Set();
  function visit(file){
    const name=rel(file);
    if(seen.has(name))return;
    seen.add(name);
    if(!name.startsWith(dir+'/') && !name.startsWith('repo/argent/'))throw Error('outside source path '+name);
    if(!fs.existsSync(file)){missing.add(name);return;}
    included.add(name);
    if(!file.endsWith('.mjs')&&!file.endsWith('.js'))return;
    const script=new vm.SourceTextModule(fs.readFileSync(file,'utf8'),{identifier:name});
    for(const target of script.dependencySpecifiers??script.moduleRequests.map(x=>x.specifier)){
      if(isBuiltin(target))continue;
      if(!target.startsWith('.')) throw Error('undeclared module '+target);
      const next=path.resolve(path.dirname(file),target);
      visit(next);
    }
  }
  visit(path.join(base,dir,entry));
  const files=Array.from(included).sort();
  const sv=files.filter(p=>p.startsWith(dir+'/'));
  return {entry,sv:sv.length,argent:files.length-sv.length,missing:[...missing].sort(),files};
}
const current=trace('silverveil','src/personal/server.mjs');
if(current.missing.length)throw Error('unresolved imports: '+current.missing.join(', '));
for(const f of current.files)if(!/^(silverveil\/src\/(personal|llm|session|persona|util|powertools|agent)\/|repo\/argent\/silverline\/core\/)/.test(f))throw Error('out of scope '+f);
const reviewed=JSON.parse(fs.readFileSync(new URL('./approved.json',import.meta.url),'utf8'));
if(JSON.stringify(reviewed.slice().sort())!==JSON.stringify(current.files))
  throw Error('The entry imports have changed. Review the module list before building.');
const brief=x=>({sv:x.sv,argentPathsPresent:x.argent,missingPaths:x.missing.length});
const summary={personal:brief(current)};
console.log(JSON.stringify({summary,files:current.files},null,2));
