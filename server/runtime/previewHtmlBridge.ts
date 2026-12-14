import { normalizeProjectPath } from '../security';

export function serializeJsForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export interface PreviewBridgeOptions {
  bridgeNonce?: string;
  parentOrigin?: string;
  cspMeta?: string;
  baseTagHref?: string;
}

export function injectPreviewRuntimeBridge(
  html: string,
  projectId: string,
  _token: string,
  previewBasePath: string,
  opts?: PreviewBridgeOptions
): string {
  const safeProjectId = serializeJsForHtmlScript(projectId);
  const safeBasePath = serializeJsForHtmlScript(previewBasePath);
  const effectiveBaseHref = opts?.baseTagHref || previewBasePath;
  const safeAssetBaseHref = serializeJsForHtmlScript(effectiveBaseHref);
  const safeNonce = serializeJsForHtmlScript(opts?.bridgeNonce || '');
  const safeParentOrigin = serializeJsForHtmlScript(opts?.parentOrigin || '');

  const bridge = `<script>(function(){var PID=${safeProjectId},BASE=${safeBasePath},ABS_BASE=${safeAssetBaseHref},NONCE=${safeNonce},PARENT_ORIGIN=${safeParentOrigin},BOOT_AT=Date.now(),sentErr=false,sentReady=false,mountObserver=null,graceTimer=null,origFetch=window.fetch,pendingFetches={},pendingAssets={};function post(payload){try{if(window.parent&&window.parent!==window){if(NONCE&&payload&&typeof payload==='object'){payload.bridgeNonce=NONCE;}var target=(PARENT_ORIGIN&&PARENT_ORIGIN!=='null')?PARENT_ORIGIN:(window.location.origin&&window.location.origin!=='null'?window.location.origin:'*');window.parent.postMessage(payload,target);}}catch(_){}}function stopMountWatchers(){try{if(mountObserver){mountObserver.disconnect();mountObserver=null;}}catch(_){}if(graceTimer){clearTimeout(graceTimer);graceTimer=null;}}function emitReady(){if(sentErr||sentReady)return;sentReady=true;stopMountWatchers();post({type:'carmen-preview-ready',projectId:PID,mountTimeMs:Math.max(0,Date.now()-BOOT_AT)});}function sendErr(msg,extra){sentErr=true;stopMountWatchers();var m=String(msg||'Runtime error').slice(0,500);var p={type:'carmen-preview-error',projectId:PID,message:m};if(extra&&extra.code)p.code=extra.code;if(extra&&typeof extra.status==='number')p.status=extra.status;post(p);}function rewriteRootUrl(val){if(typeof val!=='string')return val;if(val.length>1&&val.charAt(0)==='/'&&val.charAt(1)!=='/'&&val.indexOf('/preview/')!==0&&val.indexOf('/api/')!==0){return ABS_BASE+val.slice(1);}return val;}function extractSafeHeaders(raw){var out={};if(!raw)return out;function add(k,v){var kl=String(k||'').trim().toLowerCase();if(!kl||kl==='cookie'||kl==='origin'||kl==='host'||kl.indexOf('x-carmen-')===0)return;if(kl==='authorization'||kl==='accept'||kl==='x-requested-with'||kl==='content-type'||kl.indexOf('x-app-')===0){var sv=String(v==null?'':v).replace(/[\\r\\n]/g,'').slice(0,2048);if(sv)out[kl]=sv;}}try{if(typeof Headers!=='undefined'&&raw instanceof Headers){raw.forEach(function(v,k){add(k,v);});}else if(Array.isArray(raw)){for(var i=0;i<raw.length;i++){if(Array.isArray(raw[i])&&raw[i].length>=2)add(raw[i][0],raw[i][1]);}}else if(typeof raw==='object'){Object.keys(raw).forEach(function(k){add(k,raw[k]);});}}catch(_){}return out;}function decodeBase64Bytes(b64){var bin=atob(String(b64||''));var arr=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++){arr[i]=bin.charCodeAt(i);}return arr;}try{var origSetAttr=Element.prototype.setAttribute;Element.prototype.setAttribute=function(name,value){if(typeof name==='string'&&(name==='src'||name==='poster')&&typeof value==='string'){var t=this.tagName;if(t==='IMG'||t==='SOURCE'||t==='VIDEO'||t==='AUDIO'||t==='TRACK'){value=rewriteRootUrl(value);}}return origSetAttr.call(this,name,value);};[typeof HTMLImageElement!=='undefined'?HTMLImageElement.prototype:null,typeof HTMLMediaElement!=='undefined'?HTMLMediaElement.prototype:null,typeof HTMLSourceElement!=='undefined'?HTMLSourceElement.prototype:null].forEach(function(proto){if(!proto)return;var desc=Object.getOwnPropertyDescriptor(proto,'src');if(desc&&desc.set&&desc.get){Object.defineProperty(proto,'src',{configurable:true,enumerable:desc.enumerable,get:function(){return desc.get.call(this);},set:function(v){return desc.set.call(this,rewriteRootUrl(v));}});}});}catch(_){}window.addEventListener('message',function(ev){if(!ev||ev.source!==window.parent)return;if(PARENT_ORIGIN&&ev.origin!==PARENT_ORIGIN)return;var d=ev.data;if(!d||typeof d!=='object'||d.projectId!==PID||!d.reqId)return;if(NONCE&&d.bridgeNonce!==NONCE)return;if(d.type==='carmen-preview-fetch-result'){var entry=pendingFetches[d.reqId];if(!entry)return;delete pendingFetches[d.reqId];clearTimeout(entry.timer);if(d.error){entry.reject(new Error(d.error));return;}var stCode=Number(d.status)||200;var headers=new Headers({'Content-Type':d.contentType||'application/json'});var isNullBody=stCode===204||stCode===205||stCode===304;var respBody=isNullBody?null:(d.isBase64?decodeBase64Bytes(d.body||''):(d.body||''));entry.resolve(new Response(respBody,{status:stCode,headers:headers}));return;}if(d.type==='carmen-preview-asset-result'){var aEntry=pendingAssets[d.reqId];if(!aEntry)return;delete pendingAssets[d.reqId];clearTimeout(aEntry.timer);aEntry.resolve(d);}});function proxyFetchThroughParent(apiPath,init,reqObj){return new Promise(function(resolve,reject){if(!window.parent||window.parent===window){reject(new Error('Parent bridge unavailable'));return;}var reqId='cpf_'+Math.random().toString(36).slice(2)+Date.now().toString(36);var timer=setTimeout(function(){delete pendingFetches[reqId];reject(new Error('Preview API bridge timeout'));},12000);pendingFetches[reqId]={resolve:resolve,reject:reject,timer:timer};var bodyStr;if(init&&typeof init.body==='string'){bodyStr=init.body;}else if(init&&init.body!=null){try{bodyStr=String(init.body);}catch(_){bodyStr='';}}var hdrs=extractSafeHeaders((init&&init.headers)||(reqObj&&reqObj.headers));var method=(init&&init.method)||(reqObj&&reqObj.method)||'GET';post({type:'carmen-preview-fetch',projectId:PID,reqId:reqId,apiPath:apiPath,method:method,headers:hdrs,body:bodyStr});});}function proxyAssetThroughParent(assetPath){return new Promise(function(resolve){if(!window.parent||window.parent===window){resolve({ok:false});return;}var reqId='cpa_'+Math.random().toString(36).slice(2)+Date.now().toString(36);var timer=setTimeout(function(){delete pendingAssets[reqId];resolve({ok:false});},10000);pendingAssets[reqId]={resolve:resolve,timer:timer};post({type:'carmen-preview-asset',projectId:PID,reqId:reqId,assetPath:assetPath});});}function extractPreviewApiPath(rawUrl){if(typeof rawUrl!=='string')return null;if(rawUrl.indexOf('/api/')===0&&rawUrl.indexOf('/preview/')!==0)return 'api/'+rawUrl.slice(5);if(rawUrl.indexOf('./api/')===0)return 'api/'+rawUrl.slice(6);if(rawUrl.indexOf('api/')===0)return rawUrl;var bIdx=rawUrl.indexOf(BASE+'api/');if(bIdx!==-1)return 'api/'+rawUrl.slice(bIdx+(BASE+'api/').length);if(ABS_BASE&&ABS_BASE!==BASE){var abIdx=rawUrl.indexOf(ABS_BASE+'api/');if(abIdx!==-1)return 'api/'+rawUrl.slice(abIdx+(ABS_BASE+'api/').length);}return null;}if(typeof origFetch==='function'){window.fetch=function(input,init){var reqObj=(input&&typeof Request!=='undefined'&&input instanceof Request)?input:null;var rawUrl=typeof input==='string'?input:(reqObj?reqObj.url:'');var apiPath=extractPreviewApiPath(rawUrl);if(apiPath&&window.location&&window.location.protocol==='about:'&&window.parent&&window.parent!==window){return proxyFetchThroughParent(apiPath,init,reqObj);}var rewrittenInput=input;try{if(typeof input==='string'&&input.indexOf('/api/')===0&&input.indexOf('/preview/')!==0){rewrittenInput=ABS_BASE+input.slice(1);}else if(reqObj){var u=reqObj.url;var idx=u.indexOf('/api/');if(idx>0&&u.indexOf('/preview/')===-1&&u.indexOf(window.location.origin)===0){rewrittenInput=new Request(ABS_BASE+u.slice(idx+1),reqObj);}}}catch(_){}var p=origFetch.call(this,rewrittenInput,init);if(!apiPath)return p;return p.then(function(resp){var ct=(resp.headers&&resp.headers.get('content-type'))||'';if((resp.redirected&&resp.url&&resp.url.indexOf('/preview/')===-1)||ct.indexOf('text/html')!==-1){return proxyFetchThroughParent(apiPath,init,reqObj);}return resp;}).catch(function(err){if(window.parent&&window.parent!==window){return proxyFetchThroughParent(apiPath,init,reqObj);}throw err;});};}window.addEventListener('error',function(e){if(!e)return;if(e.target&&e.target!==window){var tag=String(e.target.tagName||'').toUpperCase();var url=e.target.src||e.target.href||'';if(!url)return;if(tag==='LINK'){var rel=String(e.target.rel||'').toLowerCase();if(rel!=='stylesheet')return;}if(tag==='IMG'&&(url.indexOf(BASE)!==-1||(ABS_BASE&&url.indexOf(ABS_BASE)!==-1))&&!e.target.getAttribute('data-carmen-retried')&&window.parent&&window.parent!==window){var matchedBase=(ABS_BASE&&url.indexOf(ABS_BASE)!==-1)?ABS_BASE:BASE;var assetIdx=url.indexOf(matchedBase);var relAsset=url.slice(assetIdx+matchedBase.length).split(/[?#]/)[0];if(relAsset){e.target.setAttribute('data-carmen-retried','1');proxyAssetThroughParent(relAsset).then(function(res){if(res&&res.ok&&res.dataUrl){e.target.src=res.dataUrl;return;}sendErr('Gagal memuat resource img: '+url,{status:res&&res.status});});return;}}if(tag==='SCRIPT'||tag==='LINK'||tag==='IMG'){if(typeof origFetch==='function'&&url.indexOf(BASE)!==-1&&window.location&&window.location.protocol!=='about:'){origFetch.call(window,url).then(function(r){if(!r.ok){return r.text().then(function(txt){sendErr('Gagal memuat '+tag.toLowerCase()+': '+url+' (HTTP '+r.status+')'+(txt?' — '+txt.slice(0,220):''),{status:r.status});});}sendErr('Gagal memuat resource '+tag.toLowerCase()+': '+url);}).catch(function(){sendErr('Gagal memuat resource '+tag.toLowerCase()+': '+url);});}else{sendErr('Gagal memuat resource '+tag.toLowerCase()+': '+url);}return;}}sendErr((e&&e.message)||'Uncaught error');},true);window.addEventListener('unhandledrejection',function(e){var r=e&&e.reason;sendErr((r&&r.message)||String(r||'Unhandled rejection'));});window.addEventListener('securitypolicyviolation',function(e){var dir=(e&&e.violatedDirective)||'CSP';var uri=(e&&e.blockedURI)||'inline';sendErr('CSP memblokir '+dir+': '+uri);});function hasMountedContent(){var root=document.getElementById('root')||document.getElementById('app');if(root&&root.children.length>0)return true;if(document.body){var txt=(document.body.innerText||'').trim();if(txt.length>0)return true;var els=document.body.querySelectorAll('canvas,svg,img,video,iframe,input,button,form,table');if(els.length>0)return true;for(var i=0;i<document.body.children.length;i++){var ch=document.body.children[i];if(ch.tagName!=='SCRIPT'&&ch.tagName!=='STYLE'&&ch.id!=='root'&&ch.id!=='app')return true;}}return false;}function startMountWatch(){if(sentErr||sentReady)return;if(hasMountedContent()){emitReady();return;}var rootEl=document.getElementById('root')||document.getElementById('app');var hasModule=!!document.querySelector('script[type="module"]');if(!rootEl||!hasModule){emitReady();return;}if(typeof MutationObserver==='function'&&!mountObserver){try{mountObserver=new MutationObserver(function(){if(hasMountedContent()){emitReady();}});mountObserver.observe(document.body||rootEl,{childList:true,subtree:true});}catch(_){}}if(!graceTimer){graceTimer=setTimeout(function(){if(sentErr||sentReady)return;if(hasMountedContent()){emitReady();}else{sendErr('Aplikasi dimuat tetapi tidak merender konten (#root kosong). Periksa error mount React atau console.');}},2500);}}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',function(){setTimeout(startMountWatch,30);});window.addEventListener('load',function(){if(!sentReady&&!sentErr)startMountWatch();});}else{setTimeout(startMountWatch,30);}})();</script>`;

  const visualInspectorScript = `<script>(function(){var PID=${safeProjectId},NONCE=${safeNonce},PARENT_ORIGIN=${safeParentOrigin},active=false,overlay=null,label=null,lastEl=null;function postSel(el){try{if(!window.parent||window.parent===window||!el||el.nodeType!==1)return;var parts=[];var cur=el;while(cur&&cur.nodeType===1&&parts.length<5){var s=cur.tagName.toLowerCase();if(cur.id){s+='#'+cur.id;parts.unshift(s);break;}var cls=typeof cur.className==='string'?cur.className.trim().split(/\\s+/).filter(Boolean).slice(0,2).join('.'):'';if(cls)s+='.'+cls;parts.unshift(s);cur=cur.parentElement;}var cs=window.getComputedStyle?window.getComputedStyle(el):null;var txt=String(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,240);var payload={type:'carmen-preview-element-selected',projectId:PID,element:{tagName:el.tagName.toLowerCase(),id:el.id||'',className:typeof el.className==='string'?el.className.trim():'',text:txt,selector:parts.join(' > '),computedStyles:cs?{color:cs.color,backgroundColor:cs.backgroundColor,fontSize:cs.fontSize,padding:cs.padding}:undefined}};if(NONCE)payload.bridgeNonce=NONCE;var target=(PARENT_ORIGIN&&PARENT_ORIGIN!=='null')?PARENT_ORIGIN:(window.location.origin&&window.location.origin!=='null'?window.location.origin:'*');window.parent.postMessage(payload,target);}catch(_){}}function ensureOverlay(){if(overlay)return;overlay=document.createElement('div');overlay.setAttribute('data-carmen-inspector','1');overlay.style.cssText='position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #B52A42;background:rgba(181,42,66,0.12);border-radius:3px;transition:all 60ms ease;display:none;';label=document.createElement('div');label.setAttribute('data-carmen-inspector','1');label.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;background:#151618;color:#fff;font:11px/1.3 monospace;padding:2px 6px;border-radius:4px;border:1px solid #B52A42;display:none;max-width:280px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';document.documentElement.appendChild(overlay);document.documentElement.appendChild(label);}function hideOverlay(){if(overlay)overlay.style.display='none';if(label)label.style.display='none';lastEl=null;}function onMove(e){if(!active)return;var t=e.target;if(!t||t.nodeType!==1||t.getAttribute('data-carmen-inspector')==='1'||t===document.documentElement||t===document.body){hideOverlay();return;}lastEl=t;ensureOverlay();var r=t.getBoundingClientRect();overlay.style.display='block';overlay.style.left=r.left+'px';overlay.style.top=r.top+'px';overlay.style.width=r.width+'px';overlay.style.height=r.height+'px';var cls=typeof t.className==='string'&&t.className.trim()?'.'+t.className.trim().split(/\\s+/)[0]:'';label.textContent='<'+t.tagName.toLowerCase()+cls+'> '+Math.round(r.width)+'x'+Math.round(r.height);label.style.display='block';label.style.left=Math.max(4,Math.min(window.innerWidth-200,r.left))+'px';label.style.top=Math.max(4,r.top-24)+'px';}function onClick(e){if(!active)return;var t=e.target;if(!t||t.nodeType!==1||t.getAttribute('data-carmen-inspector')==='1')return;e.preventDefault();e.stopPropagation();postSel(t);}function setActive(next){if(active===next)return;active=next;if(active){document.addEventListener('mousemove',onMove,true);document.addEventListener('click',onClick,true);document.documentElement.style.cursor='crosshair';}else{document.removeEventListener('mousemove',onMove,true);document.removeEventListener('click',onClick,true);document.documentElement.style.cursor='';hideOverlay();}}function sendCapture(reqId,res){try{if(!window.parent||window.parent===window)return;var p=Object.assign({type:'carmen-preview-capture-result',projectId:PID,reqId:reqId},res);if(NONCE)p.bridgeNonce=NONCE;var target=(PARENT_ORIGIN&&PARENT_ORIGIN!=='null')?PARENT_ORIGIN:(window.location.origin&&window.location.origin!=='null'?window.location.origin:'*');window.parent.postMessage(p,target);}catch(_){}}function capturePreview(reqId,maxWidth,maxBytes){try{hideOverlay();var vw=Math.max(320,Math.min(2560,window.innerWidth||800));var vh=Math.max(240,Math.min(1800,window.innerHeight||600));var limW=Math.max(320,Math.min(1280,Number(maxWidth)||1280));var limBytes=Math.max(65536,Math.min(1572864,Number(maxBytes)||1572864));var scale=vw>limW?(limW/vw):1;var outW=Math.max(1,Math.round(vw*scale));var outH=Math.max(1,Math.round(vh*scale));var clone=document.documentElement.cloneNode(true);clone.querySelectorAll('script,[data-carmen-inspector]').forEach(function(n){n.remove();});var cssText='';try{for(var i=0;i<document.styleSheets.length;i++){try{var rules=document.styleSheets[i].cssRules;if(rules){for(var j=0;j<rules.length;j++){cssText+=rules[j].cssText+'\\n';}}}catch(_){}}}catch(_){}if(cssText){var st=document.createElement('style');st.textContent=cssText;var hd=clone.querySelector('head');if(hd)hd.appendChild(st);}var bg=window.getComputedStyle?window.getComputedStyle(document.body||document.documentElement).backgroundColor:'';var serialized=new XMLSerializer().serializeToString(clone);var svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+vw+'" height="'+vh+'"><foreignObject width="100%" height="100%">'+serialized+'</foreignObject></svg>';var img=new Image();img.onload=function(){try{var c=document.createElement('canvas');c.width=outW;c.height=outH;var ctx=c.getContext('2d');if(!ctx){sendCapture(reqId,{ok:false,error:'Canvas 2D tidak tersedia.'});return;}if(bg&&bg!=='rgba(0, 0, 0, 0)'&&bg!=='transparent'){ctx.fillStyle=bg;ctx.fillRect(0,0,outW,outH);}ctx.drawImage(img,0,0,outW,outH);var mime='image/png';var dataUrl=c.toDataURL(mime);var b64=dataUrl.split(',')[1]||'';var bytes=Math.floor(b64.length*3/4);if(bytes>limBytes){mime='image/jpeg';dataUrl=c.toDataURL(mime,0.82);b64=dataUrl.split(',')[1]||'';bytes=Math.floor(b64.length*3/4);}if(bytes>limBytes){sendCapture(reqId,{ok:false,error:'Ukuran screenshot melebihi batas maksimum.'});return;}sendCapture(reqId,{ok:true,imageBase64:b64,imageMimeType:mime,width:outW,height:outH,byteLength:bytes});}catch(err){sendCapture(reqId,{ok:false,error:err&&err.message?err.message:'Gagal merender tangkapan pratinjau.'});}};img.onerror=function(){sendCapture(reqId,{ok:false,error:'Gagal mengonversi pratinjau menjadi gambar.'});};img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);}catch(err){sendCapture(reqId,{ok:false,error:err&&err.message?err.message:'Gagal menangkap pratinjau.'});}}window.addEventListener('message',function(ev){if(!ev||ev.source!==window.parent)return;if(PARENT_ORIGIN&&ev.origin!==PARENT_ORIGIN)return;var d=ev.data;if(!d||typeof d!=='object'||d.projectId!==PID)return;if(NONCE&&d.bridgeNonce!==NONCE)return;if(d.type==='carmen-preview-inspect-mode'){setActive(Boolean(d.enabled));}else if(d.type==='carmen-preview-capture'&&typeof d.reqId==='string'){capturePreview(d.reqId,d.maxWidth,d.maxBytes);}});})();</script>`;

  const cspMetaTag = opts?.cspMeta
    ? `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(opts.cspMeta)}" />`
    : '';
  const baseTag = `<base href="${escapeHtml(effectiveBaseHref)}" />`;
  const headInjection = `${cspMetaTag}${baseTag}${bridge}${visualInspectorScript}`;

  // Skip HTML comments so `<!-- <head> -->` cannot swallow the injected CSP meta tag and runtime bridge
  const injectAfterFirstRealTag = (source: string, tagName: 'head' | 'html', insert: string): string | null => {
    const tokenRe = new RegExp(`<!--([\\s\\S]*?)-->|<${tagName}(?:\\s[^>]*)?>`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(source)) !== null) {
      if (match[0].startsWith('<!--')) continue;
      const insertAt = match.index + match[0].length;
      return source.slice(0, insertAt) + insert + source.slice(insertAt);
    }
    return null;
  };

  const withHead = injectAfterFirstRealTag(html, 'head', headInjection);
  if (withHead !== null) return withHead;
  const withHtml = injectAfterFirstRealTag(html, 'html', `<head>${headInjection}</head>`);
  if (withHtml !== null) return withHtml;
  return `${headInjection}${html}`;
}

export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });
}

export function renderPreviewErrorHtml(opts: {
  projectId: string;
  token?: string;
  status: number;
  title: string;
  message: string;
  code?: string;
  bridgeNonce?: string;
  parentOrigin?: string;
  cspMeta?: string;
}): string {
  const safePid = serializeJsForHtmlScript(opts.projectId);
  const safeMsg = serializeJsForHtmlScript(opts.message);
  const safeCode = serializeJsForHtmlScript(opts.code || '');
  const safeNonce = serializeJsForHtmlScript(opts.bridgeNonce || '');
  const safeParentOrigin = serializeJsForHtmlScript(opts.parentOrigin || '');
  const safeStatus = Number(opts.status) || 500;
  const cspMetaTag = opts.cspMeta
    ? `\n  <meta http-equiv="Content-Security-Policy" content="${escapeHtml(opts.cspMeta)}" />`
    : '';
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="UTF-8" />${cspMetaTag}
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(opts.title)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #0E0F11; color: #E8E9EA; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
    .card { max-width: 520px; width: 100%; background: #151618; border: 1px solid #26282C; border-radius: 8px; padding: 20px; }
    .badge { display: inline-block; font-family: monospace; font-size: 11px; color: #EF6B73; border: 1px solid rgba(239,107,115,0.4); border-radius: 4px; padding: 2px 8px; margin-bottom: 10px; }
    h1 { font-size: 16px; font-weight: 600; margin-bottom: 8px; }
    p { font-size: 13px; color: #B4B7BD; line-height: 1.5; word-break: break-word; font-family: monospace; background: #0E0F11; border: 1px solid #26282C; border-radius: 6px; padding: 10px 12px; }
  </style>
  <script>
    try {
      if (window.parent && window.parent !== window) {
        var parentOrigin = ${safeParentOrigin};
        var nonce = ${safeNonce};
        var msg = {
          type: 'carmen-preview-error',
          projectId: ${safePid},
          status: ${safeStatus},
          code: ${safeCode},
          message: ${safeMsg}
        };
        if (nonce) msg.bridgeNonce = nonce;
        var target = (parentOrigin && parentOrigin !== 'null') ? parentOrigin : (window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*');
        window.parent.postMessage(msg, target);
      }
    } catch (_) {}
  </script>
</head>
<body>
  <div class="card">
    <span class="badge">HTTP ${safeStatus}</span>
    <h1>${escapeHtml(opts.title)}</h1>
    <p>${escapeHtml(opts.message)}</p>
  </div>
</body>
</html>`;
}

export function extractLocalAssetsFromHtml(html: string): {
  moduleEntries: string[];
  classicScripts: string[];
  stylesheets: string[];
} {
  const moduleEntries: string[] = [];
  const classicScripts: string[] = [];
  const stylesheets: string[] = [];

  const isExternal = (u: string) => /^(https?:\/\/|\/\/|data:|blob:|mailto:|#)/i.test(u);

  const scriptRegex = /<script\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRegex.exec(html)) !== null) {
    const attrs = m[1] || '';
    const srcMatch = /\bsrc=(["'])([^"']+)\1/i.exec(attrs);
    if (!srcMatch) continue;
    const rawSrc = srcMatch[2].trim();
    if (!rawSrc || isExternal(rawSrc)) continue;
    const norm = normalizeProjectPath(rawSrc.replace(/^\.?\//, '').split(/[?#]/)[0]);
    if (!norm) continue;
    if (/\btype=(["'])module\1/i.test(attrs)) {
      moduleEntries.push(norm);
    } else {
      classicScripts.push(norm);
    }
  }

  const linkRegex = /<link\b([^>]*)>/gi;
  while ((m = linkRegex.exec(html)) !== null) {
    const attrs = m[1] || '';
    if (!/\brel=(["'])stylesheet\1/i.test(attrs)) continue;
    const hrefMatch = /\bhref=(["'])([^"']+)\1/i.exec(attrs);
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[2].trim();
    if (!rawHref || isExternal(rawHref)) continue;
    const norm = normalizeProjectPath(rawHref.replace(/^\.?\//, '').split(/[?#]/)[0]);
    if (norm) stylesheets.push(norm);
  }

  return { moduleEntries, classicScripts, stylesheets };
}

export interface PreviewStaticResult {
  status: number;
  contentType: string;
  body: Buffer | string;
  installing?: boolean;
  packageManager?: 'npm' | 'bun';
  missingPackages?: string[];
  errorReason?: string;
}

export function escapeScriptBody(js: string): string {
  return js.replace(/<\/(script)/gi, '<\\/$1');
}

export function escapeStyleBody(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}
