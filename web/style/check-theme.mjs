#!/usr/bin/env node
// check-theme.mjs <theme.css> [...]   Refuses a theme that would make the app unreadable. No dependencies; runs in bun, or node 22.18 and up.
import {readFileSync} from 'node:fs';
import {lin,ratio} from './contrast.ts';
const CONTRACT=new URL('./contract.css',import.meta.url);

/* Every pair the components draw: [front, behind, least contrast]. Text 4.5, marks and control edges 3. */
const PAIRS=[
...['--surface-page','--surface-raised','--surface-sunken'].flatMap(b=>[['--text',b,4.5],['--text-muted',b,4.5]]),
['--link','--surface-page',4.5],['--status-needs-you-edge','--surface-raised',4.5],...['--surface-page','--surface-raised','--surface-sunken'].map(b=>['--status-stuck',b,4.5]),['--action-text','--action',4.5],['--focus','--surface-page',3],['--border-control','--surface-page',3],
...['keyword','string','comment','number','type'].flatMap(s=>['--surface-page','--surface-sunken'].map(b=>['--syntax-'+s,b,4.5])),
['--status-needs-you-text','--status-needs-you',4.5],['--status-stuck-text','--status-stuck-fill',4.5],
...['needs-you-edge','stuck','working','waiting','ended'].map(s=>['--status-'+s,'--surface-page',3]),
...['needs-you-edge','working','waiting'].map(s=>['--status-'+s,'--surface-sunken',3]),
['--frame-text','--surface-frame',4.5],['--frame-text','--frame-selected',4.5],
...['needs-you','stuck','working','waiting'].flatMap(s=>[['--frame-'+s,'--surface-frame',3],['--frame-'+s,'--frame-selected',3]]),
['--terminal-text','--terminal',4.5]];
/* Pairs that must not look alike: [a, b, least OKLab distance]. 0.02 is about the smallest step an eye can see. */
const APART=[...['--status-','--frame-'].flatMap(p=>[['needs-you','stuck'],['needs-you','working'],['needs-you','waiting'],['stuck','working'],['stuck','waiting'],['working','waiting']].map(([a,b])=>[p+a,p+b,.1])),
['--status-needs-you','--status-stuck-fill',.05],['--status-needs-you','--surface-page',.08],['--status-stuck-fill','--surface-page',.08]];
/* Iowan Old Style and Georgia come with the system and are not shipped: a device without them takes the next font in the theme's list. */
const FONTS=['Figtree','Geist Mono','Atkinson Hyperlegible Next','Atkinson Hyperlegible Mono','Instrument Sans','system-ui','sans-serif','serif','ui-monospace','monospace','ui-sans-serif','ui-serif','Iowan Old Style','Georgia'];

const strip=s=>s.replace(/\/\*[\s\S]*?\*\//g,'');
export function readContract(){
  const src=readFileSync(CONTRACT,'utf8'),names={};
  for(const [,need,name,kind,lo,hi,what] of src.matchAll(/@(required|optional) (--[\w-]+) (color|font|length|percent|number|shadow)(?: (\S+) (\S+))?: (.*?) \*\//g))names[name]={need,kind,lo,hi,what};
  for(const [,n,v] of strip(src).matchAll(/(--[\w-]+):([^;]+);/g))names[n].def??=v.trim();
  return names;
}
/* A theme is one :root block of "name: value;" lines. Anything else is refused. */
function parse(src){
  const errs=[],vals={},m=strip(src).trim().match(/^:root\s*\{([^{}]*)\}$/);
  if(!m)return {errs:['must be exactly one :root{ } block of values: no other selectors, @rules or nested blocks'],vals,modes:[]};
  let modes=['light','dark'];
  for(const line of m[1].split(';').map(s=>s.trim()).filter(Boolean)){
    const i=line.indexOf(':'),n=line.slice(0,i).trim(),v=line.slice(i+1).trim();
    if(n==='color-scheme'){if(/^(light|dark|light dark)$/.test(v))modes=v.split(' ');else errs.push(`color-scheme must be light, dark or "light dark", not "${v}"`);}
    else if(!n.startsWith('--'))errs.push(`"${line.slice(0,40)}" is not a contract name: a theme sets values only`);
    else if(n in vals)errs.push(`${n} is set twice`);
    else vals[n]=v;}
  return {errs,vals,modes};
}
const split=s=>{const out=[];let d=0,cur='';for(const c of s){if(c==='(')d++;if(c===')')d--;if(c===','&&!d){out.push(cur.trim());cur='';}else cur+=c;}return [...out,cur.trim()];};
const lab=([r,g,b])=>{const l=Math.cbrt(.4122214708*r+.5363325363*g+.0514459929*b),m=Math.cbrt(.2119034982*r+.6806995451*g+.1073969566*b),s=Math.cbrt(.0883024619*r+.2817188376*g+.6299787005*b);return [.2104542553*l+.793617785*m-.0040720468*s,1.9779984951*l-2.428592205*m+.4505937099*s,.0259040371*l+.7827717662*m-.808675766*s];};
const unlab=([L,a,b])=>{const l=(L+.3963377774*a+.2158037573*b)**3,m=(L-.1055613458*a-.0638541728*b)**3,s=(L-.0894841775*a-1.291485548*b)**3;return [4.0767416621*l-3.3077115913*m+.2309699292*s,-1.2684380046*l+2.6097574011*m-.3413193965*s,-.0041960863*l-.7034186147*m+1.707614701*s].map(v=>Math.min(1,Math.max(0,v)));};
/* Colour value -> linear RGB. Allowed: #rgb, #rrggbb, light-dark(a,b), var(--name), color-mix(in oklab,a N%,b). */
function colour(v,mode,get,seen=[]){
  let m;v=v.trim();
  if(m=v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i))return (m[1].length===3?[...m[1]].map(c=>c+c):m[1].match(/../g)).map(h=>lin(parseInt(h,16)/255));
  if(m=v.match(/^light-dark\((.*)\)$/s)){const p=split(m[1]);if(p.length===2){const c=p.map(x=>colour(x,mode,get,seen));return c[mode==='light'?0:1];}}
  if(m=v.match(/^var\((--[\w-]+)\)$/)){if(seen.includes(m[1]))throw `${m[1]} refers to itself`;const x=get(m[1]);if(x===undefined)throw `${m[1]} has no value`;return colour(x,mode,get,[...seen,m[1]]);}
  if(m=v.match(/^color-mix\(in oklab,(.*)\)$/s)){const p=split(m[1]),q=p[0]?.match(/^(.*\S)\s+(\d+(?:\.\d+)?)%$/s);if(p.length===2&&q&&q[2]<=100){const a=lab(colour(q[1],mode,get,seen)),b=lab(colour(p[1],mode,get,seen)),k=q[2]/100;return unlab(a.map((x,i)=>x*k+b[i]*(1-k)));}}
  throw `"${v}" is not an allowed colour. Use #rrggbb, light-dark(), var(--name) or color-mix(in oklab, a N%, b)`;
}
const dist=(a,b)=>Math.hypot(...lab(a).map((x,i)=>x-lab(b)[i]));

export function check(src){
  const C=readContract(),{errs,vals,modes}=parse(src),low={};
  /* A theme is pasted into the page's style element, which a closing tag would end. */
  if(src.includes('<'))errs.push('a theme may not hold "<"');
  for(const n in C)if(C[n].need==='required'&&!(n in vals))errs.push(`missing required value ${n} (${C[n].what})`);
  for(const n in vals){
    const c=C[n],v=vals[n];
    if(!c){errs.push(`unknown name ${n}`);continue;}
    if(/url\(|image|src\(|expression|javascript|@|\\/i.test(v)){errs.push(`${n}: no URLs, images or escapes in a theme`);continue;}
    if(c.kind==='length'||c.kind==='percent'||c.kind==='number'){const u=c.kind==='length'?'px':c.kind==='percent'?'%':'',m=v.match(/^(\d+(?:\.\d+)?)(px|%)?$/);if(!m||(m[2]||'')!==u||+m[1]<parseFloat(c.lo)||+m[1]>parseFloat(c.hi))errs.push(`${n}: must be from ${c.lo} to ${c.hi}, not "${v}"`);}
    if(c.kind==='font'){const f=v.split(',').map(s=>s.trim().replace(/^(['"])(.*)\1$/,'$2'));if(f.some(x=>!/^[\w -]+$/.test(x)))errs.push(`${n}: must be a plain list of font names`);else if(f.some(x=>!FONTS.includes(x)))errs.push(`${n}: the app does not ship "${f.find(x=>!FONTS.includes(x))}". It ships: ${FONTS.join(', ')}`);}
    if(c.kind==='shadow'&&v!=='none'&&!/^(-?\d+(px)?\s+){2,4}(#[0-9a-f]{6}([0-9a-f]{2})?|light-dark\(#[0-9a-f]{6,8},\s*#[0-9a-f]{6,8}\))$/i.test(v))errs.push(`${n}: must be none, or offsets then a #rrggbbaa colour`);
  }
  const get=n=>vals[n]??C[n]?.def;
  /* The names the author actually set behind a default, so a failure points at something they can change. */
  const roots=n=>n in vals||!C[n]?.def?[n]:[...new Set([...C[n].def.matchAll(/var\((--[\w-]+)\)/g)].flatMap(m=>roots(m[1])))];
  const from=(...ns)=>ns.filter(n=>!(n in vals)&&C[n].def).map(n=>`. You did not set ${n}; its default comes from ${roots(n).join(' and ')}`).join('');
  for(const mode of modes){
    const val={};
    for(const n in C)if(C[n].kind==='color'&&get(n)!==undefined)try{val[n]=colour(get(n),mode,get);}catch(e){const t=`${n}: ${e}`;if(!errs.includes(t))errs.push(t);}
    for(const [f,b,min] of PAIRS)if(val[f]&&val[b]){const r=ratio(val[f],val[b]);const k=min===4.5?'text':'marks and edges';low[mode]??={};low[mode][k]=Math.min(low[mode][k]??99,r);if(r<min)errs.push(`${mode}: ${f} on ${b} is ${r.toFixed(2)}:1, needs ${min}:1${from(f,b)}`);}
    // The lightest thing that could pass behind a glass terminal is white, and its words must still read.
    const g=parseFloat(get('--glass'))/100;if(g>0&&val['--terminal']&&val['--terminal-text']){const over=val['--terminal'].map(v=>{const s=v<=.0031308?v*12.92:1.055*v**(1/2.4)-.055;return lin(s*(1-g)+g);}),r=ratio(val['--terminal-text'],over);if(r<4.5)errs.push(`${mode}: --terminal-text over white through --glass ${get('--glass')} is ${r.toFixed(2)}:1, needs 4.5:1`);}
    for(const [a,b,min] of APART)if(val[a]&&val[b]){const d=dist(val[a],val[b]);if(d<min)errs.push(`${mode}: ${a} and ${b} look too alike (${d.toFixed(3)} apart, needs ${min})${from(a,b)}`);}
  }
  return {errs,low,set:Object.keys(vals).length,modes};
}
if(process.argv[1]&&import.meta.url===new URL('file://'+process.argv[1]).href){
  const C=Object.values(readContract()),req=C.filter(c=>c.need==='required').length;
  if(process.argv.length<3){console.log('usage: check-theme.mjs theme.css [...]');process.exit(2);}
  console.log(`contract: ${req} required, ${C.length-req} optional`);let bad=0;
  for(const f of process.argv.slice(2)){const r=check(readFileSync(f,'utf8'));bad+=r.errs.length>0;
    console.log(`${r.errs.length?'FAIL':'PASS'} ${f}  sets ${r.set}, ${r.modes.join(' + ')}  `+r.modes.map(m=>r.low[m]?`${m} lowest: `+Object.entries(r.low[m]).map(([k,v])=>`${k} ${v.toFixed(2)}`).join(', '):'').join(' | '));
    r.errs.forEach(e=>console.log('   - '+e));}
  process.exit(bad?1:0);
}
