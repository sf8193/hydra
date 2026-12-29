#!/usr/bin/env node
// lint-raw.mjs   Fails if a component uses a raw colour, font or corner, or a name that is not in the contract.
import {readFileSync} from 'node:fs';
import {readContract} from './check-theme.mjs';
const C=readContract(),D=new URL('./',import.meta.url),NAMED='white|black|red|blue|green|gr[ae]y|orange|yellow|purple|pink|brown|teal|navy|gold|silver';
export function lint(file,src){
  const out=[],add=(m,why)=>out.push(`${file}:${src.slice(0,m.index).split('\n').length} ${why}: ${m[0].trim().slice(0,70)}`);
  // Blanked, keeping line numbers: comments, the status shapes (masks have no colour), and the office artwork.
  const blank=s=>s.replace(/[^\n]/g,' ');
  let t=src.replace(/\/\*[\s\S]*?\*\//g,blank).replace(/--_shape:url\("[^"]*"\)/g,blank).replace(/<svg class="layer[\s\S]*?<\/svg>/g,blank).replace(/^const (LOOK|sprite)=[\s\S]*?;$/gm,blank).replace(/&#?\w+;/g,blank);
  for(const m of t.matchAll(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi))if(!/href="$/.test(t.slice(0,m.index)))add(m,'raw colour');
  for(const m of t.matchAll(/\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch)\([^)]*\)/gi))add(m,'raw colour');
  for(const m of t.matchAll(new RegExp(`(?:color|background|border[\\w-]*|fill|stroke|outline|shadow)["']?\\s*[:=][^;}"]*\\b(?:${NAMED})\\b`,'gi')))add(m,'raw colour');
  for(const m of t.matchAll(/font-family:\s*(?!var\(|inherit)[^;}]+|[;{ ]font:\s*(?!inherit|var\()[^;}]+/g))add(m,'raw font');
  for(const m of t.matchAll(/border-radius:([^;}"]+)/g))if(m[1].replace(/min\(calc\(var\(--radius\)\*[\d.]+\),var\(--glass-blur\)\)|inherit|var\(--radius\)|calc\(var\(--radius\)\*[\d.]+\)/g,'').split(/\s+/).some(x=>x&&!/^(0|50%)$/.test(x)))add(m,'raw corner');
  for(const m of t.matchAll(/var\((--[\w-]+)/g))if(!(m[1] in C)&&!m[1].startsWith('--_'))add(m,'not in the contract');
  return out;
}
/* Looks stay out of layout.css, and phone or desktop rules stay out of components.css, so each change has one file. */
export function sides(layout,components){
  const out=[],bare=s=>s.replace(/\/\*[\s\S]*?\*\//g,'');
  for(const m of bare(layout).matchAll(/[;{]\s*((?:color|background|border|box-shadow|font|outline|opacity|filter|transition)[\w-]*):/g))out.push(`layout.css sets a look: ${m[1]}`);
  for(const m of bare(components).matchAll(/@media\s*\((?:max|min)-width[^)]*\)/g))out.push(`components.css depends on the width: ${m[0]}`);
  return out;
}
/** @type {readonly string[]} */
export const LINT_FILES=['components.css','page.css','chat.css','layout.css','../main.tsx','../home.tsx','../chat.tsx','../act.tsx','../mic.tsx','../frame.tsx','../markdown.tsx'];
if(import.meta.url===new URL('file://'+process.argv[1]).href){
  const read=f=>readFileSync(new URL(f,D),'utf8'),all=[...LINT_FILES.flatMap(f=>lint(f,read(f))),...sides(read('layout.css'),read('components.css'))];
  all.forEach(x=>console.log(x));console.log(all.length?`FAIL ${all.length} raw values`:'PASS only contract names; looks and layout stay in their own files');process.exit(all.length?1:0);
}
