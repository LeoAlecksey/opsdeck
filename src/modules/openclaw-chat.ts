import { invoke } from "./ipc";
import { ask, esc, toast } from "./ui";
import { newLife } from "./life";

type Turn = { session: string; agent: string; question: string; answer: string; model: string; seconds: number };
type Agent = { id: string; name?: string; model?: string };
type Pending = { agent: string; message: string; start: number };
type Room = { agent: string; session: string; turns: Turn[]; agents: Agent[]; selected: Map<string,string>; drafts: Map<string,{agent:string; text:string}>; pending: Map<string,Pending>; errors: Map<string,string> };

function fresh(): Room {
  return { agent:"",session:"",turns:[],agents:[],selected:new Map(),drafts:new Map(),pending:new Map(),errors:new Map() };
}

export function openClawChat(host: HTMLElement) {
  const life = newLife();
  const rooms = new Map<string, Room>();
  let id = "", timer: number | undefined, disposed = false;
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
  const active = () => rooms.get(id);
  const field = () => q<HTMLTextAreaElement>(".oc-message");
  const visible = (room: Room) => !disposed && active() === room && !!q(".oc-chat");

  function choose(room: Room, agent: string, session?: string) {
    room.agent = agent;
    room.session = session || room.selected.get(agent) || [...room.pending].find(([,v])=>v.agent===agent)?.[0]
      || [...room.turns].reverse().find(v=>v.agent===agent)?.session || crypto.randomUUID();
    room.selected.set(agent,room.session);
  }

  function tick() {
    const room=active();
    const pending=room?.pending.get(room.session);
    const node=q(".oc-time");
    if (node && pending) {
      const sec=Math.floor((Date.now()-pending.start)/1000);
      node.textContent=Math.floor(sec/60)+":"+String(sec%60).padStart(2,"0");
    }
  }

  function listThreads(room: Room) {
    const {agent,session,turns}=room;
    const query=q<HTMLInputElement>(".oc-search").value.trim().toLowerCase();
    const matches=new Set<string>();
    const threads=new Map<string,string>();
    for (const v of turns) if (v.agent===agent) {
      if (query && (v.question.toLowerCase().includes(query) || v.answer.toLowerCase().includes(query))) matches.add(v.session);
      const title=threads.get(v.session)||v.question;
      threads.delete(v.session);
      threads.set(v.session,title);
    }
    for (const [key,v] of room.pending) if (v.agent===agent && !threads.has(key)) threads.set(key,v.message);
    for (const [key,draft] of room.drafts) {
      if (draft.agent===agent && !threads.has(key)) threads.set(key,draft.text);
    }
    const items=[...threads].reverse().filter(([key,text])=>!query || matches.has(key)
      || text.toLowerCase().includes(query) || room.drafts.get(key)?.text.toLowerCase().includes(query)
      || room.pending.get(key)?.message.toLowerCase().includes(query));
    q(".oc-chat nav").innerHTML=items.map(([key,text])=>{
      const prefix=room.pending.has(key)?"… ":room.drafts.has(key)?"Черновик · ":"";
      return `<button data-chat="thread" data-session="${esc(key)}" aria-pressed="${key===session}" data-no-i18n>${prefix}${esc(text.slice(0,80))}</button>`;
    }).join("") || (query?'<span class="muted">Совпадений нет</span>':"");
  }

  function draw(room: Room) {
    if (!visible(room)) return;
    const {agent,session,agents,turns}=room;
    const pending=room.pending.get(session);
    const rows=turns.filter(x=>x.session===session && x.agent===agent);
    const model=agents.find(a=>a.id===agent)?.model;
    const question=(text:string)=>`<article class="oc-user"><b>Ваше сообщение</b><div data-no-i18n>${esc(text)}</div></article>`;
    q(".oc-chat").innerHTML=`<aside>
      <label>Агент<select class="oc-agent">${agents.map(a=>`<option value="${esc(a.id)}" ${a.id===agent?"selected":""}>${esc(a.name||a.id)}</option>`).join("")}</select></label>
      <button data-chat="new">＋ Новый диалог</button>
      <input class="oc-search" type="search" placeholder="Поиск по диалогам" aria-label="Поиск по диалогам">
      <nav></nav>
    </aside><div class="oc-conversation">
      <header><strong data-no-i18n>${esc(agent)}</strong><span class="muted" data-no-i18n>${esc(model)}</span>
      ${rows.length && !pending?'<button class="ghost" data-chat="forget">Удалить из истории</button>':""}</header>
      <div class="oc-transcript" role="log">
      ${!rows.length && !pending?'<p class="muted">Отправьте первое сообщение. Агент может использовать разрешённые ему инструменты.</p>':""}
      ${rows.map((v,i)=>`${question(v.question)}<article><b data-no-i18n>${esc(agent)}</b>
        <small class="muted">${esc(v.model)} · ${v.seconds}s</small>
        <div data-no-i18n>${esc(v.answer)}</div><button class="ghost" data-chat="copy" data-index="${i}">Копировать</button></article>`).join("")}
      ${pending?`${question(pending.message)}<p class="muted"><span>Агент отвечает…</span> <span class="oc-time"></span></p>`:""}
      ${room.errors.has(session)?`<p role="alert">${esc(room.errors.get(session))}</p>`:""}
      </div><div class="oc-composer">
      <textarea class="oc-message" rows="3" maxlength="32768" placeholder="Сообщение агенту…" aria-label="Сообщение агенту"></textarea>
      <div class="row"><span class="muted">Enter — отправить, Shift+Enter — новая строка</span>
      ${pending?'<button data-chat="cancel">Прервать ожидание</button>':'<button class="primary" data-chat="send">Отправить</button>'}</div></div>
    </div>`;
    field().value=room.drafts.get(session)?.text||"";
    listThreads(room);
    const log=q(".oc-transcript");
    log.scrollTop=log.scrollHeight;
    tick();
  }

  async function send(room: Room) {
    const {agent,session}=room, message=field().value.trim(), profile=id;
    if (!message || room.pending.has(session)) return;
    room.drafts.delete(session);
    room.pending.set(session,{agent,message,start:Date.now()});
    room.errors.delete(session);
    draw(room);
    field().focus();
    try {
      const turn=await invoke<Turn>("openclaw_chat_send",{id:profile,agent,session,message});
      room.turns.push(turn);
      if (room.turns.length>200) room.turns.shift();
    } catch (err) {
      if (!room.drafts.get(session)) room.drafts.set(session,{agent,text:message});
      room.errors.set(session,String(err));
    } finally {
      room.pending.delete(session);
      if (visible(room) && room.session===session) {
        const typing=document.activeElement===field();
        draw(room);
        if (typing) field().focus();
      } else if (visible(room) && room.agent===agent) {
        listThreads(room);
      }
    }
  }

  async function click(btn: HTMLElement,room:Room) {
    const {session,agent}=room, profile=id;
    switch(btn.dataset.chat) {
      case "new": choose(room,agent,crypto.randomUUID());break;
      case "thread": choose(room,agent,btn.dataset.session);break;
      case "send": return send(room);
      case "cancel": await invoke("openclaw_chat_cancel",{id:profile,session});return;
      case "copy": {
        const row=room.turns.filter(v=>v.session===session && v.agent===agent)[Number(btn.dataset.index)];
        await navigator.clipboard.writeText(row.answer);toast("Скопировано");return;
      }
      case "forget":
        if (await ask("Удалить диалог?","История исчезнет из OpsDeck. Сеанс на сервере сохранится.",{danger:true})===null) return;
        await invoke("openclaw_chat_forget",{id:profile,session});
        room.turns=room.turns.filter(v=>v.session!==session);
        room.drafts.delete(session);
        room.selected.delete(agent);
        choose(room,agent);break;
    }
    if (visible(room)) {draw(room);field().focus();}
  }

  life.on(host,"click",e=>{
    const btn=(e.target as HTMLElement).closest<HTMLElement>("[data-chat]");
    const room=active();
    if (btn && room) void click(btn,room).catch(err=>toast(String(err),"err"));
  });
  life.on(host,"change",e=>{
    const room=active(), target=e.target as HTMLSelectElement;
    if (room && target.matches(".oc-agent")) {choose(room,target.value);draw(room);}
  });
  life.on(host,"input",e=>{
    const room=active();
    if (!room) return;
    if (e.target===field()) {
      const text=field().value;
      if (text.trim()) room.drafts.set(room.session,{agent:room.agent,text});
      else room.drafts.delete(room.session);
    } else if (e.target!==q(".oc-search")) return;
    listThreads(room);
  });
  life.on<KeyboardEvent>(host,"keydown",e=>{
    const room=active();
    if (room && e.target===field() && e.key==="Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();void send(room);
    }
  });

  function hide() {id="";window.clearInterval(timer);host.classList.remove("oc-chat-host");}
  return {
    hide,
    reset(profile:string) {rooms.delete(profile);},
    dispose() {disposed=true;hide();life.dispose();rooms.clear();},
    async show(profile:string,agents:Agent[],preferred:string) {
      if (disposed) return;
      if (!agents.length) {host.textContent="Создайте агента на вкладке «Агенты».";return;}
      const room=rooms.get(profile)||fresh();
      rooms.set(profile,room);
      room.agents=agents;
      if (!room.pending.size) room.turns=await invoke<Turn[]>("openclaw_chat_history",{id:profile});
      if (disposed) return;
      if (preferred || !agents.some(a=>a.id===room.agent)) choose(room,preferred || agents[0].id);
      id=profile;
      host.classList.add("oc-chat-host");
      host.innerHTML='<div class="oc-chat"></div>';
      timer=window.setInterval(tick,1000);
      draw(room);field().focus();
    },
  };
}
