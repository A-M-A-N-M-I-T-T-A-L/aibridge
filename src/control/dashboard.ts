/**
 * Self-contained web dashboard (§14.4). One HTML file, no CDN, no build step,
 * served by the daemon at /ui. Talks to the control API + /events WebSocket.
 */

export function DASHBOARD_HTML(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<link rel="icon" href="data:," />
<title>aibridge · control plane</title>
<style>
  :root {
    --bg:#0b100d; --panel:#0e1511; --panel2:#111a14; --line:#1e2d23;
    --ink:#d7e8dc; --muted:#7e9a86; --signal:#6ef2a0; --warn:#e7c46a; --bad:#f08383;
    --mono:"SFMono-Regular",Consolas,"Liberation Mono",Menlo,monospace;
  }
  * { box-sizing:border-box }
  body { margin:0; background:var(--bg); color:var(--ink); font:13px/1.5 var(--mono) }
  a { color:var(--signal); text-decoration:none }
  button, input, textarea, select { font:inherit; color:inherit }
  button { background:var(--panel2); border:1px solid var(--line); padding:6px 12px; cursor:pointer }
  button:hover { border-color:var(--signal); color:var(--signal) }
  button.primary { background:var(--signal); color:#06110a; border-color:var(--signal); font-weight:700 }
  button.primary:hover { filter:brightness(1.1); color:#06110a }
  .app { display:grid; grid-template-columns:210px 1fr; min-height:100vh }
  aside { border-right:1px solid var(--line); padding:20px 0; position:sticky; top:0; height:100vh; overflow:auto }
  .brand { padding:0 20px 18px; font-size:16px; letter-spacing:.04em; border-bottom:1px solid var(--line); margin-bottom:12px }
  .brand b { color:var(--signal) }
  .brand small { display:block; color:var(--muted); font-size:10px; margin-top:4px }
  nav a { display:block; padding:8px 20px; color:var(--muted); border-left:2px solid transparent }
  nav a:hover { color:var(--ink); background:var(--panel) }
  nav a.on { color:var(--signal); border-left-color:var(--signal); background:var(--panel) }
  main { padding:24px 30px; max-width:1100px }
  h1 { font-size:20px; margin:0 0 4px; font-weight:600 }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.14em; color:var(--muted); margin:28px 0 10px }
  .lede { color:var(--muted); margin:0 0 22px }
  .grid { display:grid; gap:12px }
  .g2 { grid-template-columns:repeat(2,minmax(0,1fr)) }
  .g3 { grid-template-columns:repeat(3,minmax(0,1fr)) }
  .g4 { grid-template-columns:repeat(4,minmax(0,1fr)) }
  .card { background:var(--panel); border:1px solid var(--line); padding:14px 16px }
  .card .k { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.1em }
  .card .v { font-size:26px; margin-top:6px; color:var(--signal) }
  table { width:100%; border-collapse:collapse; font-size:12px }
  th,td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line) }
  th { color:var(--muted); font-weight:500; text-transform:uppercase; font-size:10px; letter-spacing:.1em }
  .dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:7px; background:var(--muted) }
  .dot.ok { background:var(--signal) } .dot.warn { background:var(--warn) } .dot.bad { background:var(--bad) }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap }
  .spacer { flex:1 }
  input, textarea, select { background:var(--bg); border:1px solid var(--line); padding:8px 10px; width:100% }
  input:focus, textarea:focus, select:focus { outline:none; border-color:var(--signal) }
  textarea { min-height:110px; resize:vertical }
  label { display:block; color:var(--muted); font-size:11px; margin-bottom:4px; text-transform:uppercase; letter-spacing:.08em }
  .field { margin-bottom:12px }
  pre { white-space:pre-wrap; word-break:break-word; background:var(--bg); border:1px solid var(--line); padding:14px; min-height:120px; max-height:420px; overflow:auto; margin:0 }
  .reason { color:var(--warn); border-left:2px solid var(--warn); padding-left:10px; margin:6px 0 }
  .call { color:#a8c7ff; border-left:2px solid #6aa6ff; padding-left:10px; margin:6px 0 }
  .pill { display:inline-block; border:1px solid var(--line); padding:2px 7px; color:var(--muted); font-size:11px }
  .hidden { display:none }
  .toast { position:fixed; bottom:18px; right:18px; background:var(--panel2); border:1px solid var(--signal); padding:10px 14px; opacity:0; transition:opacity .2s }
  .toast.show { opacity:1 }
  .ev { font-size:11px; padding:3px 0; border-bottom:1px solid var(--line) }
  .ev .t { color:var(--muted) }
  code { color:var(--signal) }
  @media(max-width:760px){ .app{grid-template-columns:1fr} aside{position:static;height:auto} nav{display:flex;flex-wrap:wrap} .g4,.g3,.g2{grid-template-columns:1fr} }
</style>
</head>
<body>
<div class="app">
  <aside>
    <div class="brand"><b>◆ aibridge</b><small>control plane · local</small></div>
    <nav id="nav">
      <a href="#overview" class="on">▣ overview</a>
      <a href="#providers">◈ providers</a>
      <a href="#accounts">◎ accounts</a>
      <a href="#sessions">▤ sessions</a>
      <a href="#traffic">∿ live traffic</a>
      <a href="#runs">◇ orchestrator runs</a>
      <a href="#files">▧ files</a>
      <a href="#playground">▶ playground</a>
      <a href="#settings">⚙ settings</a>
      <a href="#logs">≡ logs</a>
      <a href="#connect">↗ connect your tools</a>
    </nav>
  </aside>
  <main>
    <h1 id="title">Overview</h1>
    <p class="lede" id="lede">One daemon, one state store, every provider behind one OpenAI-compatible API.</p>

    <section id="overview">
      <div class="grid g4" id="stats">
        <div class="card"><div class="k">daemon</div><div class="v" id="s-daemon">—</div></div>
        <div class="card"><div class="k">accounts</div><div class="v" id="s-accounts">—</div></div>
        <div class="card"><div class="k">sessions</div><div class="v" id="s-sessions">—</div></div>
        <div class="card"><div class="k">requests</div><div class="v" id="s-requests">—</div></div>
      </div>
      <h2>live event stream</h2>
      <div class="card" id="events"><div class="ev t">connecting…</div></div>
    </section>

    <section id="providers" class="hidden">
      <h2>Provider adapters</h2>
      <table><thead><tr><th>id</th><th>name</th><th>models</th><th>reasoning</th><th>vision</th><th>status</th></tr></thead><tbody id="providers-body"></tbody></table>
    </section>

    <section id="accounts" class="hidden">
      <h2>Accounts</h2>
      <table><thead><tr><th>account</th><th>provider</th><th>state</th><th>last checked</th><th></th></tr></thead><tbody id="accounts-body"></tbody></table>
      <h2>Add account (manual capture)</h2>
      <div class="grid g2">
        <div><div class="field"><label>provider id</label><input id="new-account-provider" value="longcat" /></div>
        <div class="field"><label>cookie header (optional)</label><input id="new-account-cookies" placeholder="sid=abc; other=xyz" /></div>
        <button id="add-account" class="primary">Add account</button></div>
        <div class="card"><p>Anonymous providers such as <code>longcat</code> need no credentials. For others, use <code>aibridge login &lt;provider&gt; --from-chrome</code> or paste a Cookie header from DevTools.</p></div>
      </div>
    </section>

    <section id="sessions" class="hidden">
      <h2>Stateful sessions</h2>
      <table><thead><tr><th>id</th><th>label</th><th>provider</th><th>turns</th><th>tokens</th><th></th></tr></thead><tbody id="sessions-body"></tbody></table>
    </section>

    <section id="traffic" class="hidden">
      <h2>Live traffic inspector</h2>
      <div class="card" id="traffic-body" style="min-height:200px">Waiting for requests…</div>
    </section>

    <section id="runs" class="hidden">
      <h2>Orchestrator runs</h2>
      <div id="runs-body" class="card">No runs yet. Enable the orchestrator and request <code>swarm/auto</code>.</div>
    </section>

    <section id="files" class="hidden">
      <h2>Generated files</h2>
      <table><thead><tr><th>name</th><th>mime</th><th>size</th><th>url</th></tr></thead><tbody id="files-body"></tbody></table>
    </section>

    <section id="playground" class="hidden">
      <h2>Prompt playground</h2>
      <div class="grid g2">
        <div>
          <div class="field"><label>model</label><input id="pg-model" value="longcat/longcat-chat" /></div>
          <div class="field"><label>prompt</label><textarea id="pg-prompt" placeholder="Say hello.">Say hello in one sentence.</textarea></div>
          <div class="row"><label><input type="checkbox" id="pg-stream" checked style="width:auto" /> stream</label>
          <label><input type="checkbox" id="pg-thinking" style="width:auto" /> thinking</label>
          <button id="pg-send" class="primary">Send</button><button id="pg-stop">Stop</button></div>
        </div>
        <div>
          <div class="k" style="color:var(--muted);font-size:11px">response</div>
          <pre id="pg-out"></pre>
          <div id="pg-reason"></div>
        </div>
      </div>
    </section>

    <section id="settings" class="hidden">
      <h2>Configuration</h2>
      <div class="card"><pre id="config-view">loading…</pre></div>
      <div style="margin-top:12px" class="row"><button id="reload-config">Reload config</button><button id="new-key">Generate API key</button><span id="new-key-value"></span></div>
    </section>

    <section id="logs" class="hidden">
      <h2>Logs</h2>
      <div class="card" id="logs-body" style="min-height:200px"></div>
    </section>

    <section id="connect" class="hidden">
      <h2>Connect your tools</h2>
      <p class="lede">Point any OpenAI client at the local gateway.</p>
      <div class="field"><label>base URL</label><input id="base-url" readonly /></div>
      <div class="field"><label>API key</label><input id="api-key" readonly /></div>
      <pre id="snippets"></pre>
    </section>
  </main>
</div>
<div class="toast" id="toast"></div>
<script>
(function(){
  var TOKEN = ${JSON.stringify(token).replace(/</g, "\\u003c")};
  var API = '';
  function errText(e){ if(!e) return ''; if(typeof e==='string') return e; return e.message||e.code||JSON.stringify(e); }
  function safeUrl(u){ var s=String(u||''); return (s.startsWith('/')||/^https?:\\/\\//i.test(s))?s:'#'; }
  function api(path, opts){ opts = opts||{}; opts.headers = opts.headers||{}; opts.headers['x-aibridge-token']=TOKEN;
    if(opts.body && typeof opts.body!=='string'){ opts.headers['content-type']='application/json'; opts.body=JSON.stringify(opts.body); }
    return fetch(API+path, opts).then(function(r){ return r.json().catch(function(){return {ok:r.ok,status:r.status};}).then(function(d){ if(d&&typeof d==='object'&&!r.ok&&!d.error){ d.error='HTTP '+r.status; } return d; }); }); }
  function toast(msg){ var t=document.getElementById('toast'); t.textContent=msg; t.className='toast show'; setTimeout(function(){t.className='toast';},2200); }
  function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
  function dot(s){ var c = /ACTIVE|ok|ready|done/.test(s)?'ok':/EXPIRED|DEGRADED|failed|bad/.test(s)?'bad':'warn'; return '<span class="dot '+c+'"></span>'+esc(s); }

  var titles={overview:'Overview',providers:'Providers',accounts:'Accounts',sessions:'Sessions',traffic:'Live traffic',runs:'Orchestrator runs',files:'Files',playground:'Playground',settings:'Settings',logs:'Logs',connect:'Connect your tools'};
  var leads={
    overview:'One daemon, one state store, every provider behind one OpenAI-compatible API.',
    providers:'Adapters are the only code that knows a website’s endpoints; everything else is shared.',
    accounts:'One logged-in identity per provider. Health, cooldowns and re-auth are tracked here.',
    sessions:'Stateless OpenAI requests mapped to stateful conversations with prefix hashing.',
    traffic:'Streaming requests, tool calls and routing decisions as they happen.',
    runs:'Optional split-and-distribute jobs. L1 balancing is always on; L2/L3 are opt-in.',
    files:'Content-addressed generated files, served locally at unguessable URLs.',
    playground:'Test a provider with tools and streaming without a harness.',
    settings:'Validated config, editable from either UI. Hot-reloaded on save.',
    logs:'Structured, redacted log records with request IDs.',
    connect:'Copy a snippet into your harness to start spending your own sessions.'
  };
  document.getElementById('nav').addEventListener('click', function(e){
    var a=e.target.closest('a'); if(!a) return; e.preventDefault();
    var id=a.getAttribute('href').slice(1);
    ['overview','providers','accounts','sessions','traffic','runs','files','playground','settings','logs','connect'].forEach(function(s){ document.getElementById(s).classList.toggle('hidden',s!==id); });
    [].forEach.call(document.querySelectorAll('#nav a'),function(x){x.classList.toggle('on',x===a);});
    document.getElementById('title').textContent=titles[id]; document.getElementById('lede').textContent=leads[id];
    if(id==='providers') loadProviders(); if(id==='accounts') loadAccounts(); if(id==='sessions') loadSessions();
    if(id==='traffic') renderTraffic();
    if(id==='files') loadFiles(); if(id==='settings') loadConfig(); if(id==='logs') loadLogs(); if(id==='runs') loadRuns();
    if(id==='connect') loadConnect();
  });

  var traffic=[];
  function renderTraffic(){
    var el=document.getElementById('traffic-body');
    if(!traffic.length){ el.textContent='Waiting for requests…'; return; }
    el.innerHTML=traffic.map(function(t){
      return '<div class="ev"><span class="t">'+new Date(t.at).toLocaleTimeString()+'</span> '+esc(t.type)+(t.providerId?' · '+esc(t.providerId):'')+(t.data&&t.data.model?' · '+esc(t.data.model):'')+(t.data&&t.data.message?' · '+esc(t.data.message):'')+'</div>';
    }).join('');
  }
  function loadStats(){
    api('/api/accounts').then(function(d){
      if(!d||d.error){ document.getElementById('s-daemon').textContent='● error'; return; }
      var acc=(d.accounts||[]).length; document.getElementById('s-accounts').textContent=acc;
      document.getElementById('s-daemon').textContent='● online';
    }).catch(function(){ document.getElementById('s-daemon').textContent='● offline'; });
    api('/api/sessions').then(function(d){ if(d&&!d.error) document.getElementById('s-sessions').textContent=(d.sessions||[]).length; });
    api('/api/metrics').then(function(d){ if(d&&!d.error){ var c=(d.counters||{})['bridge_requests_total']||0; document.getElementById('s-requests').textContent=c; } });
  }
  function loadProviders(){
    api('/api/providers').then(function(d){
      document.getElementById('providers-body').innerHTML=(d.providers||[]).map(function(p){
        var c=p.capabilities||{}; return '<tr><td><code>'+esc(p.id)+'</code></td><td>'+esc(p.name)+'</td><td>'+p.models.length+'</td><td>'+esc(c.reasoning||'—')+'</td><td>'+(c.images?'yes':'no')+'</td><td>'+dot(p.beta?'beta':'ready')+'</td></tr>';
      }).join('');
    });
  }
  function loadAccounts(){
    api('/api/accounts').then(function(d){
      document.getElementById('accounts-body').innerHTML=(d.accounts||[]).map(function(a){
        return '<tr><td>'+esc(a.id)+'</td><td>'+esc(a.provider)+'</td><td>'+dot(a.state)+'</td><td>'+new Date(a.lastChecked).toLocaleTimeString()+'</td><td><button data-reauth="'+esc(a.id)+'">re-auth</button> <button data-del="'+esc(a.id)+'">delete</button></td></tr>';
      }).join('')||'<tr><td colspan="5">No accounts yet.</td></tr>';
    });
  }
  function loadSessions(){
    api('/api/sessions').then(function(d){
      document.getElementById('sessions-body').innerHTML=(d.sessions||[]).map(function(s){
        return '<tr><td><code>'+esc(s.id)+'</code></td><td>'+esc(s.label)+'</td><td>'+esc(s.provider)+'</td><td>'+s.turns+'</td><td>~'+s.tokens+'</td><td><button data-exp="'+esc(s.id)+'">export</button> <button data-sdel="'+esc(s.id)+'">delete</button></td></tr>';
      }).join('')||'<tr><td colspan="6">No sessions yet — send a prompt in the playground.</td></tr>';
    });
  }
  function loadFiles(){
    api('/api/files').then(function(d){
      document.getElementById('files-body').innerHTML=(d.files||[]).map(function(f){
        return '<tr><td>'+esc(f.name)+'</td><td>'+esc(f.mime)+'</td><td>'+f.size+'</td><td><a href="'+esc(safeUrl(f.url))+'" target="_blank" rel="noopener">'+esc(f.url)+'</a></td></tr>';
      }).join('')||'<tr><td colspan="4">No generated files yet.</td></tr>';
    });
  }
  function loadConfig(){
    api('/api/config').then(function(d){ document.getElementById('config-view').textContent=JSON.stringify(d.config,null,2); });
  }
  function loadLogs(){
    api('/api/logs?limit=200').then(function(d){
      document.getElementById('logs-body').innerHTML=(d.logs||[]).map(function(l){
        return '<div class="ev"><span class="t">'+esc(l.time)+'</span> ['+esc(l.level)+'] '+esc(l.msg)+(l.requestId?' · '+esc(l.requestId):'')+'</div>';
      }).join('')||'<div class="ev t">No log records yet.</div>';
    });
  }
  function loadRuns(){
    api('/api/runs').then(function(d){
      var runs=d.runs||[];
      document.getElementById('runs-body').innerHTML=runs.length?runs.map(function(r){
        return '<div class="card" style="margin-bottom:8px"><b>'+esc(r.id)+'</b> · '+dot(r.status)+' · '+esc(r.model)+'<pre style="margin-top:8px">'+esc(JSON.stringify(r.dag,null,2))+'</pre></div>';
      }).join(''):'No runs yet. Enable the orchestrator and request <code>swarm/auto</code>.';
    });
  }
  function loadConnect(){
    api('/api/config').then(function(d){
      var keys=(d.config&&d.config.server&&d.config.server.apiKeys)||[];
      var base=location.origin+'/v1'; var key=keys[0]||'';
      document.getElementById('base-url').value=base; document.getElementById('api-key').value=key;
      var authLine=key?'  -H "authorization: Bearer '+key+'" \\\\n':'';
      document.getElementById('snippets').textContent=
        'curl '+base+'/chat/completions \\\\n  -H "content-type: application/json" \\\\n'+authLine+
        '  -d \\'{"model":"longcat/longcat-chat","messages":[{"role":"user","content":"hi"}],"stream":true}\\'\\n\\n'+
        '# opencode / Cline / Aider\\nOPENAI_BASE_URL='+base+(key?'\\nOPENAI_API_KEY='+key:'');
    });
  }

  document.getElementById('add-account').addEventListener('click', function(){
    var provider=document.getElementById('new-account-provider').value.trim();
    var raw=document.getElementById('new-account-cookies').value.trim();
    var cookies={}; raw.split(/;\\s*/).forEach(function(part){ var i=part.indexOf('='); if(i>0) cookies[part.slice(0,i).trim()]=part.slice(i+1).trim(); });
    api('/api/accounts',{method:'POST',body:{providerId:provider,cookies:cookies}}).then(function(d){ toast(d&&d.error?errText(d.error):('added '+provider)); loadAccounts(); });
  });
  document.getElementById('accounts-body').addEventListener('click',function(e){
    var r=e.target.getAttribute('data-reauth'); var del=e.target.getAttribute('data-del');
    if(r){ api('/api/accounts/'+encodeURIComponent(r)+'/reauth',{method:'POST'}).then(function(d){toast(d&&d.error?errText(d.error):'re-auth started');loadAccounts();}); }
    if(del){ api('/api/accounts/'+encodeURIComponent(del),{method:'DELETE'}).then(function(d){toast(d&&d.error?errText(d.error):'removed');loadAccounts();}); }
  });
  document.getElementById('sessions-body').addEventListener('click',function(e){
    var exp=e.target.getAttribute('data-exp'); var del=e.target.getAttribute('data-sdel');
    if(exp){ window.open(API+'/api/sessions/'+encodeURIComponent(exp)+'/export?token='+encodeURIComponent(TOKEN),'_blank'); }
    if(del){ api('/api/sessions/'+encodeURIComponent(del),{method:'DELETE'}).then(function(){toast('session removed');loadSessions();}); }
  });
  document.getElementById('reload-config').addEventListener('click',function(){ loadConfig(); toast('config reloaded'); });
  document.getElementById('new-key').addEventListener('click',function(){
    api('/api/keys',{method:'POST'}).then(function(d){
      if(!d||d.error||!d.key){ toast(errText(d&&d.error)||'failed to generate key'); return; }
      document.getElementById('new-key-value').textContent=d.key;
      document.getElementById('api-key').value=d.key;
      loadConnect();
      toast('API key generated');
    });
  });

  var controller=null;
  document.getElementById('pg-send').addEventListener('click',function(){
    var model=document.getElementById('pg-model').value.trim();
    var prompt=document.getElementById('pg-prompt').value;
    var stream=document.getElementById('pg-stream').checked;
    var thinking=document.getElementById('pg-thinking').checked;
    var out=document.getElementById('pg-out'), reason=document.getElementById('pg-reason');
    out.textContent=''; reason.innerHTML='';
    controller=new AbortController();
    var headers={'content-type':'application/json','authorization':'Bearer '+(document.getElementById('api-key').value||'aibridge')};
    var payload={model:model,messages:[{role:'user',content:prompt}],stream:stream};
    if(thinking) payload.reasoning_effort='high';
    fetch(API+'/v1/chat/completions',{method:'POST',headers:headers,body:JSON.stringify(payload),signal:controller.signal})
    .then(function(res){
      if(!res.ok) return res.text().then(function(t){ throw new Error('HTTP '+res.status+': '+t.slice(0,300)); });
      if(!stream) return res.json().then(function(j){ var m=(j.choices&&j.choices[0]&&j.choices[0].message)||{}; out.textContent=m.content||''; if(m.reasoning_content){ var d=document.createElement('div'); d.className='reason'; d.textContent=m.reasoning_content; reason.appendChild(d);} toast('done'); });
      var reader=res.body.getReader(), dec=new TextDecoder(), buf='', reasonEl=null;
      function pump(){ return reader.read().then(function(x){
        if(x.done){ toast('stream complete'); return; }
        buf+=dec.decode(x.value,{stream:true}); var cut;
        while((cut=buf.indexOf('\\n\\n'))!==-1){
          var block=buf.slice(0,cut); buf=buf.slice(cut+2);
          block.split(/\\r?\\n/).forEach(function(line){
            if(!line.startsWith('data:')) return; var data=line.slice(5).trim(); if(data==='[DONE]') return;
            try{ var j=JSON.parse(data);
              if(j.error){ out.textContent+='\\n[error] '+(j.error.message||j.error.code); return; }
              var d=(j.choices&&j.choices[0]&&j.choices[0].delta)||{};
              if(d.content) out.textContent+=d.content;
              if(d.reasoning_content){ if(!reasonEl){ reasonEl=document.createElement('div'); reasonEl.className='reason'; reason.appendChild(reasonEl); } reasonEl.textContent+=d.reasoning_content; }
              if(d.tool_calls){ d.tool_calls.forEach(function(c){ var el=document.createElement('div'); el.className='call'; el.textContent='tool call: '+(c.function&&c.function.name||'?')+' '+(c.function&&c.function.arguments||''); reason.appendChild(el); }); }
            }catch(e){}
          });
        }
        return pump();
      }); }
      return pump();
    }).catch(function(err){ if(err.name!=='AbortError') out.textContent+='\\n[error] '+err.message; });
  });
  document.getElementById('pg-stop').addEventListener('click',function(){ if(controller) controller.abort(); });

  function connectWS(){
    var proto=location.protocol==='https:'?'wss':'ws';
    var ws=new WebSocket(proto+'://'+location.host+'/events?token='+encodeURIComponent(TOKEN));
    var events=document.getElementById('events');
    ws.onmessage=function(ev){
      var e; try{ e=JSON.parse(ev.data); }catch(err){ return; }
      var line=document.createElement('div'); line.className='ev';
      line.innerHTML='<span class="t">'+new Date(e.at).toLocaleTimeString()+'</span> '+esc(e.type)+(e.providerId?' · '+esc(e.providerId):'')+(e.data&&e.data.message?' · '+esc(e.data.message):'');
      events.insertBefore(line,events.firstChild); while(events.children.length>60) events.removeChild(events.lastChild);
      if(/^(request\\.|tool\\.|route\\.|auth\\.expired|provider\\.degraded)/.test(e.type)){
        traffic.unshift(e); if(traffic.length>100) traffic.pop(); renderTraffic();
      }
      if(e.type==='request.finished'||e.type==='request.started') loadStats();
    };
    ws.onclose=function(){ setTimeout(connectWS,2000); };
  }
  loadStats(); loadConnect(); connectWS();
})();
</script>
</body>
</html>`;
}
