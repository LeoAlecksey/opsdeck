import { openClawIcon } from "./openclaw-icon";
import { openClawChat } from "./openclaw-chat";
import { helpBtn } from "./help-btn";
import { invoke } from "./ipc";
import { ask, esc, toast } from "./ui";
import { newLife } from "./life";

type Profile = {
  id: string; name: string; mode: string; state_dir: string; config_path: string; cli_path: string;
  gateway_port: number; gateway_url: string; ssh_host: string; provider: string; ai_port: number;
  ai_model: string; ai_url: string; has_token: boolean;
};
type Profiles = { active: string; profiles: Profile[] };
type Status = { running: boolean; ready: boolean; leased: boolean; history: string[] };
type Agent = { id: string; name?: string; model?: string; workspace?: string };
type Skill = { name: string; skillKey?: string; description?: string; disabled?: boolean; eligible?: boolean };
type Fields = Record<string, string | boolean | number | string[]>;

function input(name: string, label: string, value: string | number = "", placeholder = "", type = "text") {
  return `<label>${esc(label)}<input name="${name}" type="${type}" autocomplete="off" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;
}
function checkbox(name: string, label: string) {
  return `<label class="check"><input type="checkbox" name="${name}"> ${esc(label)}</label>`;
}
function button(action: string, label: string, key = "", primary = false) {
  return `<button type="button" class="${primary ? "primary" : "ghost"}" data-oc="${action}" data-key="${esc(key)}">${esc(label)}</button>`;
}
const tabs = { overview: "Обзор", chat: "Чат", ai: "Модели ИИ", agents: "Агенты", skills: "Навыки", updates: "Обновления", logs: "Журнал" };

export function mountOpenClaw(root: HTMLElement) {
  const life = newLife();
  let all: Profiles = { active: "", profiles: [] };
  let tab = "overview", disposed = false, busy = false;
  const states = new Map<string, Status>();
  const current = () => all.profiles.find(p => p.id === all.active);
  root.innerHTML = `<div class="page oc"><div class="page-head"><h2>${openClawIcon(32)} OpenClaw</h2>
    <div class="row"><select aria-label="Сервер OpenClaw"></select>${button("new", "Добавить сервер", "", true)}${helpBtn("openclaw")}</div></div>
    <div class="oc-tabs row"></div><div class="oc-content"></div><div class="oc-feedback" role="status"></div>
    <dialog><form></form></dialog></div>`;
  const q = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const content = q(".oc-content"), feedback = q(".oc-feedback"), select = q<HTMLSelectElement>("select");
  const chat = openClawChat(content);
  let listedAgents: Agent[] = [];
  const dialog = q<HTMLDialogElement>("dialog"), form = q<HTMLFormElement>("form");
  const status = (id: string) => invoke<Status>("openclaw_status", { id });
  const action = <T>(operation: string, options: Fields = {}) => invoke<T>("openclaw_action", { id: all.active, operation, options });
  const activeTabs = (p: Profile) => Object.entries(tabs).filter(([k]) => p.mode !== "external" || ["overview","logs"].includes(k));

  function render() {
    chat.hide();
    const p = current();
    select.hidden = !p;
    select.innerHTML = all.profiles.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join("");
    select.value = all.active;
    q(".oc-tabs").innerHTML = p ? activeTabs(p).map(([k,v]) => button("tab",v,k,k===tab)).join("") : "";
    if (!p) {
      content.innerHTML = `<h3>Подключите первый сервер</h3><p class="muted">Запустите Gateway на этом компьютере или подключитесь к серверу по URL или SSH.</p>`;
      return;
    }
    if (tab === "overview") {
      content.innerHTML = `<div class="row"><h3>Серверы</h3>${button("refresh","Обновить статус")}</div>` + all.profiles.map(v => {
        const st = states.get(v.id), active = p.id === v.id;
        const text = !st ? "Не проверен" : st.ready ? "Готов" : st.running ? "Запущен, не готов" : v.mode==="managed" ? "Остановлен" : "Недоступен";
        return `<div class="oc-entry ${active ? "selected" : ""}"><div><strong>${esc(v.name)}</strong>
          <div class="muted">${esc(v.mode==="ssh" ? v.ssh_host : v.mode==="managed" ? "127.0.0.1:"+v.gateway_port : v.gateway_url)}</div></div>
          <span class="${st?.ready ? "oc-ready" : "muted"}">${text}</span>
          ${active ? `${v.mode==="managed" ? st?.running ? button("stop","Остановить") : button("start","Запустить","",true) : ""}
          ${v.mode!=="ssh" ? button("dashboard","Control UI") : ""}${button("edit","Изменить")}${button("delete","Удалить")}` : button("activate","Выбрать",v.id)}</div>`;
      }).join("") + (p.mode==="external" ? "<p class='muted'>Для управления агентами и навыками используйте SSH.</p>" : "");
    } else if (tab==="chat") {
      content.replaceChildren();
    } else if (tab==="ai") {
      content.innerHTML = `<h3>${esc(p.name)}</h3><p>${p.provider==="keep" ? "Используются настройки OpenClaw" : esc(p.ai_model)}</p>
        <p class="muted">${esc(p.provider==="local" ? "llama.cpp · "+(p.ai_port || "авто") : p.ai_url)}</p>
        ${states.get(p.id)?.leased ? "<p>Локальный ИИ закреплён за Gateway</p>" : ""}
        ${button("edit","Изменить")}${p.provider!=="keep" ? button("sync","Синхронизировать ИИ") : ""}
        ${p.mode==="ssh" && states.get(p.id)?.leased ? button("stop","Закрыть туннель") : ""}`;
    } else if (tab==="logs") {
      content.innerHTML = button("refresh","Обновить статус") + `<pre>${esc(states.get(p.id)?.history.join("\n") || "Событий пока нет")}</pre>`;
    } else if (tab==="updates") {
      content.innerHTML = `<div class="row">${button("update_status","Проверить версию")}${button("update_dry_run","План обновления")}${button("update_run","Обновить OpenClaw")}</div>`;
    } else {
      content.innerHTML = `<div class="row">${tab==="agents" ? button("agent_add","Добавить агента") : button("skill_install","Установить навык")+button("skills_update","Обновить навыки")}${button("refresh","Обновить список")}</div><div class="oc-list"></div>`;
    }
  }

  async function refresh(preferredAgent = "") {
    const fromList = preferredAgent ? listedAgents : undefined;
    listedAgents = [];
    render();
    if (!current()) return;
    if (tab==="chat") {
      await chat.show(all.active, fromList ?? await action<Agent[]>("agents"), preferredAgent);
    } else if (tab==="agents") {
      const rows = await action<Agent[]>("agents");
      listedAgents = rows;
      q(".oc-list").innerHTML = rows.map(v => `<div class="oc-entry"><div><strong>${esc(v.name || v.id)}</strong><div class="muted">${esc(v.workspace)} ${esc(v.model)}</div></div>${button("talk","Открыть чат",v.id)}${button("agent_delete","Удалить",v.id)}</div>`).join("") || "Агентов пока нет";
    } else if (tab==="skills") {
      const report = await action<{skills: Skill[]}>("skills");
      q(".oc-list").innerHTML = report.skills.map(v => `<div class="oc-entry"><div><strong>${esc(v.name)}</strong><div class="muted">${esc(v.description)}</div></div>${button(v.disabled?"enable":"disable",v.disabled?"Включить":"Отключить",v.skillKey||v.name)}</div>`).join("") || "Навыков пока нет";
    } else if (tab==="overview" || tab==="logs" || tab==="ai") {
      const failed: string[] = [];
      await Promise.all(all.profiles.map(async v => {
        try { states.set(v.id,await status(v.id)); }
        catch (err) { states.delete(v.id); failed.push(v.name+" — "+String(err)); }
      }));
      if (failed.length) feedback.textContent=failed.join("\n");
      render();
    }
  }

  function modal(title: string, html: string, save: (data: FormData) => Promise<void>) {
    form.innerHTML = `<h3>${esc(title)}</h3>${html}<p class="form-err"></p><div class="actions">${button("close","Отмена")}<button class="primary" type="submit">Применить</button></div>`;
    form.onsubmit = e => {
      e.preventDefault();
      if (busy) return;
      void work(async () => {
        await save(new FormData(form));
        dialog.close();
        form.replaceChildren();
      });
    };
    dialog.onclose = () => { form.replaceChildren(); };
    dialog.showModal();
  }

  function profile(p?: Profile) {
    const port = all.profiles.reduce((n,v) => v.mode==="managed" && v.gateway_port>=n ? v.gateway_port+1 : n,18789);
    modal(p?"Изменить сервер":"Добавить сервер", `${input("name","Название",p?.name)}
      <label>Подключение<select name="mode"><option value="managed">Локальный Gateway</option><option value="external">Внешний URL</option><option value="ssh">SSH</option></select></label>
      <div data-mode="managed">${input("gateway_port","Порт Gateway",p?.gateway_port ?? port,"","number")}
        ${input("state_dir","Каталог состояния",p?.state_dir,"Автоматически")}${input("config_path","Файл конфигурации",p?.config_path,"Автоматически")}</div>
      <div data-mode="external">${input("gateway_url","Адрес Gateway",p?.gateway_url,"https://gateway.local")}</div>
      <div data-mode="ssh">${input("ssh_host","SSH alias / user@host",p?.ssh_host)}<p class="muted">Нужны вход по ключу и CLI OpenClaw на сервере.</p></div>
      <div data-mode="managed external">${input("cli_path","Путь к CLI",p?.cli_path,"openclaw")}
      ${input("token","Токен Gateway","",p?.has_token?"Оставьте пустым, чтобы не менять":"","password")}${p?.has_token?checkbox("clear","Удалить токен"):""}</div>
      <div data-mode="managed ssh"><label>Провайдер ИИ<select name="provider"><option value="keep">Оставить настройки OpenClaw</option><option value="local">Встроенный llama.cpp</option><option value="remote">OpenAI-совместимый сервер</option></select></label>
      <div data-ai="local">${input("ai_port","Порт ИИ (0 — авто)",p?.ai_port ?? 0,"","number")}</div>
      <div data-ai="remote">${input("ai_url","Базовый URL модели",p?.ai_url,"http://model.local:11434/v1")}</div>
      <div data-ai="local remote">${input("ai_model","Идентификатор модели",p?.ai_model ?? "opsdeck-local")}</div></div>
      ${p && states.get(p.id)?.running && p.mode==="managed" ? "<p>Сохранение остановит этот Gateway.</p>" : ""}`, async data => {
      const val = (k: string) => String(data.get(k) ?? "").trim();
      const profile: Profile = { id:p?.id ?? crypto.randomUUID(),name:val("name"),mode:val("mode"),state_dir:val("state_dir"),config_path:val("config_path"),
        cli_path:val("cli_path"),gateway_port:Number(val("gateway_port")),gateway_url:val("gateway_url"),ssh_host:val("ssh_host"),
        provider:val("provider"),ai_port:Number(val("ai_port")),ai_model:val("ai_model"),ai_url:val("ai_url"),has_token:false };
      all = await invoke<Profiles>("openclaw_profile_save",{profile,token:data.has("clear")?"":val("token")||null});
      chat.reset(profile.id);
      tab="overview";
      await refresh();
    });
    const mode = form.querySelector<HTMLSelectElement>("[name=mode]")!, provider = form.querySelector<HTMLSelectElement>("[name=provider]")!;
    mode.value = p?.mode ?? "managed";
    provider.value = p?.provider ?? "keep";
    function change() {
      provider.options[1].disabled = mode.value === "external";
      if (mode.value==="external" && provider.value==="local") provider.value="keep";
      form.querySelectorAll<HTMLElement>("[data-mode]").forEach(el => el.hidden=!el.dataset.mode!.split(" ").includes(mode.value));
      form.querySelectorAll<HTMLElement>("[data-ai]").forEach(el => el.hidden=!el.dataset.ai!.split(" ").includes(provider.value));
    }
    mode.onchange = provider.onchange = change;
    change();
  }

  async function operation(op: string, options: Fields) {
    const result = await action<unknown>(op,options);
    await refresh();
    feedback.textContent = result ? JSON.stringify(result,null,2) : "Готово";
  }

  function options(op: string, title: string) {
    const agent = op==="agent_add", update = op.startsWith("update_");
    const fields = agent ? input("agent","Идентификатор агента")+input("workspace","Рабочий каталог")+input("role","Роль")+input("model","Модель")+input("agent_dir","Каталог агента")+input("bindings","Привязки через запятую") :
      update ? `<label>Канал<select name="channel"><option value="">По умолчанию</option><option>stable</option><option>extended-stable</option><option>beta</option><option>dev</option></select></label>`+
        input("tag","Тег версии")+input("sha","SHA")+input("timeout","Таймаут, с",120,"","number")+checkbox("no_restart","Без перезапуска")+checkbox("accept_capabilities","Принять новые разрешения") :
      input("source","Источник","",op==="skills_update"?"@owner/slug":"@owner/slug, git:owner/repo, /path")+
        (op==="skills_update" ? checkbox("all","Все навыки") : input("version","Версия")+input("alias","Имя для Git или каталога"))+
        input("agent","Идентификатор агента")+checkbox("global","Глобально")+checkbox("force","Перезаписать изменения")+checkbox("force_install","Принудительная установка ClawHub")+
        checkbox("acknowledge","Подтвердить предупреждение политики установки");
    modal(title,fields,async data=>{
      const opts: Fields = {};
      for (const [k,v] of data) {
        const el = form.elements.namedItem(k) as HTMLInputElement;
        opts[k] = el.type==="checkbox" ? true : k==="timeout" ? Number(v) : k==="bindings" ? String(v).split(",").map(s=>s.trim()).filter(Boolean) : String(v).trim();
      }
      if ((op==="update_run" || opts.acknowledge || opts.force || opts.force_install || opts.accept_capabilities) &&
        await ask(title,"Подтвердите изменения на выбранном сервере.",{danger:true})===null) return;
      await operation(op,opts);
    });
  }

  async function click(op:string,key:string,title:string) {
    const id=all.active;
    switch(op) {
      case "close": dialog.close(); return;
      case "new": profile(); return;
      case "edit": profile(current()); return;
      case "activate": all=await invoke<Profiles>("openclaw_profile_activate",{id:key}); tab="overview"; break;
      case "delete":
        if (await ask("Удалить сервер?","Профиль и токен будут удалены. Файлы останутся на диске.",{danger:true})===null) return;
        all=await invoke<Profiles>("openclaw_profile_delete",{id}); states.delete(id); chat.reset(id); break;
      case "talk": tab="chat"; return refresh(key);
      case "tab": tab=key; break;
      case "start": await invoke("openclaw_gateway_start",{id}); all=await invoke<Profiles>("openclaw_profiles"); break;
      case "stop": await invoke("openclaw_gateway_stop",{id}); break;
      case "dashboard": await invoke("openclaw_open_dashboard",{id}); return;
      case "sync":
        if (await ask("Синхронизировать ИИ?",current()?.mode==="ssh" && current()?.provider==="local" ?
          "Модель станет основной. SSH-туннель откроет доступ к ней пользователям сервера до отключения или выхода из OpsDeck." :
          "Модель станет основной для агентов OpenClaw.")===null) return;
        await invoke("openclaw_ai_sync",{id}); all=await invoke<Profiles>("openclaw_profiles"); break;
      case "agent_add": case "skill_install": case "skills_update": case "update_dry_run": case "update_run": options(op,title); return;
      case "agent_delete":
        if (await ask("Удалить агента?",key+" — рабочий каталог и сеансы могут быть удалены.",{danger:true})===null) return;
        return operation(op,{agent:key});
      case "enable": case "disable": return operation("skill_toggle",{source:key,enabled:op==="enable"});
      case "update_status": return operation(op,{});
      case "refresh": break;
      default: return;
    }
    await refresh();
  }

  async function work(task:()=>Promise<void>) {
    if (busy || disposed) return;
    busy=true;
    select.disabled=true;
    const pending = document.createElement("span");
    pending.textContent="Ожидание ответа…";
    feedback.replaceChildren(pending);
    const submit=form.querySelector<HTMLButtonElement>("[type=submit]");
    if (submit) submit.disabled=true;
    try {
      await task();
    } catch (err) {
      feedback.textContent=String(err);
      if (dialog.open) q(".form-err").textContent=String(err);
      else if (!disposed) toast(String(err),"err");
    } finally {
      pending.remove();
      busy=false;
      select.disabled=false;
      if (submit) submit.disabled=false;
    }
  }
  life.on(root,"click",e=>{
    const btn=(e.target as HTMLElement).closest<HTMLElement>("[data-oc]");
    if (btn) void work(()=>click(btn.dataset.oc!,btn.dataset.key!,btn.textContent!));
  });
  life.on(select,"change",()=>void work(()=>click("activate",select.value,"")));
  void work(async()=>{all=await invoke<Profiles>("openclaw_profiles");await refresh();});
  return ()=>{disposed=true;chat.dispose();life.dispose();dialog.close();};
}
