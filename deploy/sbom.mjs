import { readFileSync } from 'node:fs';

const projects = JSON.parse(readFileSync(0,'utf8'));
const components = new Map();
const graph = new Map();

function edges(entry, ref) {
  const links = graph.get(ref) ?? new Set();
  graph.set(ref,links);
  for (const dep of Object.values(entry.dependencies ?? {})) {
    if (!dep.from || !/^\d+\.\d+\.\d+/.test(dep.version)) throw new Error('Unresolved production dependency');
    const parts = dep.from.split('/');
    const name = parts.pop();
    const [group] = parts;
    const purl = 'pkg:npm/' + (group ? encodeURIComponent(group) + '/' : '') + encodeURIComponent(name) + '@' + dep.version;
    components.set(purl,{ type:'library',name,group,version:dep.version,purl,'bom-ref':purl });
    links.add(purl);
    edges(dep,purl);
  }
}

const root = 'razrednik';
for (const project of projects) edges(project,root);
if (!components.size) throw new Error('Production dependency inventory is empty');
console.log(JSON.stringify({
  bomFormat:'CycloneDX',specVersion:'1.6',version:1,
  metadata:{ component:{ type:'application',name:root,'bom-ref':root } },
  components:[...components.values()].sort((a,b) => a.purl.localeCompare(b.purl)),
  dependencies:[...graph].map(([ref,targets]) => ({ ref,dependsOn:[...targets].sort() })),
},null,2));
