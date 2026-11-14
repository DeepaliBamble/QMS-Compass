// Module manifest: which HTML apps ship inside the desktop suite, and how each
// one is made self-contained. The build fails if any expected tag or patch
// target is missing, so a new version of an app cannot silently reintroduce a
// CDN load or an AI call.

/** Vendored replacements for CDN tags. `from` must match the source exactly. */
const JSPDF = {
  from: '<script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>',
  file: 'node_modules/jspdf/dist/jspdf.umd.min.js',
  as: 'vendor/jspdf.umd.min.js',
};
const AUTOTABLE = {
  from: '<script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.5.31/jspdf.plugin.autotable.min.js"></script>',
  file: 'node_modules/jspdf-autotable/dist/jspdf.plugin.autotable.min.js',
  as: 'vendor/jspdf.plugin.autotable.min.js',
};
const XLSX = {
  // npm's xlsx stops at 0.18.5 (CVE-2023-30533, CVE-2024-22363); 0.20.3 comes from cdn.sheetjs.com.
  from: '<script src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"></script>',
  file: 'node_modules/xlsx/dist/xlsx.full.min.js',
  as: 'vendor/xlsx.full.min.js',
};
const HTML_DOCX = {
  from: '<script src="https://cdn.jsdelivr.net/npm/html-docx-js@0.3.1/dist/html-docx.js"></script>',
  file: 'node_modules/html-docx-js/dist/html-docx.js',
  as: 'vendor/html-docx.js',
};
const MAMMOTH = {
  from: '<script src="https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js"></script>',
  file: 'node_modules/mammoth/mammoth.browser.min.js',
  as: 'vendor/mammoth.browser.min.js',
};
const PLEX_FONTS = {
  from: '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Sans+Condensed:wght@500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">',
  fonts: [
    { pkg: '@fontsource/ibm-plex-sans', weights: [400, 500, 600] },
    { pkg: '@fontsource/ibm-plex-sans-condensed', weights: [500, 600] },
    { pkg: '@fontsource/ibm-plex-mono', weights: [400, 500] },
  ],
  as: 'fonts/ibm-plex.css',
};

/**
 * DI tool: imported .json files and saved state are merged into the app state unchecked, and
 * document-type ids end up inside onclick="openDT('${id}')". A crafted file could run script.
 * This cleaner keeps only ids the tool itself creates (built-in types and CUS<timestamp>).
 */
const DI_CLEAN_STATE = `function qmsCleanState(o){
  const ok=id=>typeof id==='string'&&(/^CUS[0-9]{1,20}$/.test(id)||DOCTYPES.some(d=>d.id===id));
  o.custom=Array.isArray(o.custom)?o.custom.filter(d=>d&&ok(d.id)&&typeof d.name==='string').map(d=>({id:d.id,name:d.name,hint:'Custom document type',custom:true})):[];
  const keep=(obj,test)=>{const out={};if(obj&&typeof obj==='object')for(const k of Object.keys(obj))if(test(k))out[k]=obj[k];return out};
  o.active=keep(o.active,ok);
  o.resp=keep(o.resp,k=>{const i=k.indexOf('|');return i>0&&ok(k.slice(0,i))&&/^[A-Za-z0-9_.-]{1,40}$/.test(k.slice(i+1))});
  o.ap=keep(o.ap,k=>/^[A-Za-z0-9_|.-]{1,80}$/.test(k));
  return o}
`;

export const MODULES = [
  {
    id: 'dmaic',
    mark: 'DM',
    title: 'DMAIC Investigation',
    summary: 'Deviation investigations through Define, Measure, Analyze, Improve and Control, with AI drafting, statistics and PDF/Excel reports.',
    source: 'sources/dmaic.html',
    scriptPolicy: 'strict',
    // Gets the AI bridge (preload-ai.js). The page never holds the key or reaches the network.
    ai: true,
    vendor: [PLEX_FONTS, JSPDF, AUTOTABLE, XLSX],
    // Dead code after the patches below; CSP, the request filter and DNS rules would block it anyway.
    allowUrls: ['https://api.anthropic.com/v1/messages'],
    // Each patch must match exactly `count` times in the source.
    patches: [
      { why: 'The key lives in the main process; the page only knows whether one is set', count: 1,
        find: "try{KEY=sessionStorage.getItem('dmaic-key')||localStorage.getItem('dmaic-key')||'';",
        replace: "try{KEY=(window.qmsAI&&window.qmsAI.configured)?'managed-by-qms-compass':'';" },
      { why: 'AI requests go through the QMS Compass broker, not fetch()', count: 1,
        find: 'if(STANDALONE)return KEY?keySample:null;',
        replace: 'if(STANDALONE)return KEY&&window.qmsAI?window.qmsAI:null;' },
      { why: 'Settings points to Home → Settings instead of asking for a key here', count: 1,
        find: 'function keyPanel(){',
        replace: "function keyPanel(){return '<p class=\"help\" style=\"margin:0\">Your Claude API key is managed in QMS Compass: open <b>Home → Settings</b>. It is kept in this computer\\'s keychain and sent only to api.anthropic.com. Without a key, every step still works by hand.</p>';" },
    ],
    smoke: { selector: 'h1', text: 'DMAIC Investigation' },
  },
  {
    id: 'human-factor',
    mark: 'HF',
    title: 'Human Factor Tool',
    summary: 'Human error evaluation documents: import Word files, edit, and export to .docx.',
    source: 'sources/human-factor.html',
    // This module renders HTML from files users upload, so it gets the strictest policy.
    scriptPolicy: 'strict',
    vendor: [HTML_DOCX, MAMMOTH],
    // Exact inline-handler texts allowed by hash ('unsafe-hashes'). Anything else is blocked.
    allowHandlers: ["document.getElementById('modal').style.display='none'"],
    smoke: { selector: 'body', text: '' },
  },
  {
    id: 'di-lifecycle',
    mark: 'DI',
    title: 'Document Life Cycle DI Assessment',
    summary: 'Data integrity assessment across the document life cycle, with action plan and report.',
    source: 'sources/di-lifecycle.html',
    // Builds onclick="fn('${id}')" handlers at runtime, which no hash can cover.
    // Network is still blocked by CSP connect-src, the session filter and the DNS rules.
    scriptPolicy: 'inline',
    vendor: [],
    patches: [
      { why: 'Add the state cleaner (see DI_CLEAN_STATE)', count: 1,
        find: 'function blank(){', replace: `${DI_CLEAN_STATE}function blank(){` },
      { why: 'Clean saved state on load', count: 1,
        find: 'if(x)S=Object.assign(blank(),JSON.parse(x));', replace: 'if(x)S=qmsCleanState(Object.assign(blank(),JSON.parse(x)));' },
      { why: 'Clean imported .json files', count: 1,
        find: 'S=Object.assign(blank(),JSON.parse(rd.result));', replace: 'S=qmsCleanState(Object.assign(blank(),JSON.parse(rd.result)));' },
    ],
    smoke: { selector: 'h1', text: 'QMS Compass' },
  },
  {
    id: 'annex1',
    mark: 'A1',
    title: 'EU GMP Annex 1 Gap Assessment',
    summary: 'Gap assessment against EU GMP Annex 1 (sterile manufacturing), with scoring and report.',
    source: 'sources/annex1.html',
    scriptPolicy: 'strict',
    vendor: [],
    smoke: { selector: 'h1', text: 'QMS Compass' },
  },
];
