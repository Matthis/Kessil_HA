/*
 * Kessil card – bundled with the kessil_dongle integration.
 *
 *   type: custom:kessil-card
 *   entity: light.default_ts      # the group's light entity
 *   name: Aquarium                # optional
 *
 * Intensity, color temperature, red, amber and mode entities are found automatically
 * on the same device (via their translation keys).
 *
 * The pencil button opens the program list: rename, duplicate and delete
 * programs, download a backup and import programs from a JSON file. It uses the
 * integration's actions (export_programs, save_program, rename_program,
 * delete_program); presets are read-only.
 *
 * The curve button of a program opens the editor: drag points in time or value,
 * tap the chart to add a point, set channel values and effects per point, then
 * save (or save as a new program). Presets can only be saved as a new program.
 *
 * In manual mode, effect buttons below the sliders play an effect now
 * (thunderstorm, clouds, aurora) via the run_effect action; tapping the running
 * effect stops it. Effects in a daily program are set in the curve editor.
 */

const DOMAIN = "kessil_dongle";
const CARD_VERSION = "0.4.0";

const CHANNELS = [
  { key: "intensity", label: { de: "Intensität", en: "Intensity" }, track: "linear-gradient(90deg,#16202c,#4fc3f7)", index: 0 },
  { key: "color", label: { de: "Farbtemperatur", en: "Color temperature" }, track: "linear-gradient(90deg,#ffd98a,#ffffff,#d9d4ff)", index: 1, kelvin: true },
  { key: "spectrum", label: { de: "Spektrum", en: "Spectrum" }, track: "linear-gradient(90deg,#9e9e9e,#ffffff)", index: 1 },
  { key: "red", label: { de: "Rot", en: "Red" }, track: "linear-gradient(90deg,#3a1414,#e53935)", index: 3 },
  { key: "amber", label: { de: "Amber", en: "Amber" }, track: "linear-gradient(90deg,#3a2410,#f5761a)", index: 4 },
];

// Color temperature range per lamp type (groups on the dongle are per type).
// Tuna Sun: 6000-9000 K for all Tuna Sun models per manufacturer specs.
// Tuna Blue is left out on purpose: specs disagree and its channel mapping on
// the dongle is unverified.
const KELVIN_RANGES = {
  "Tuna Sun": [6000, 9000],
};

const pct = (raw) => Math.round((raw * 100) / 255);
const MAX_POINTS = 20;
const MAX_NAME_BYTES = 31;
const nameBytes = (name) => new TextEncoder().encode(name.trim()).length;
/** Program points (dongle format) -> compact curve points [min, ...ui, eid]. */
const compact = (points) => points.map((p) => [p.minutes, ...p.UI, p.eid ?? p.EID ?? -1]);

/** Linear interpolation over a 24 h circular schedule. points: [[min, ...ui]] */
function valueAt(points, minute, idx) {
  if (!points || points.length === 0) return 0;
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const next = sorted[(i + 1) % sorted.length];
    const start = cur[0];
    let end = next[0];
    let m = minute;
    if (end <= start) {
      end += 1440;
      if (m < start) m += 1440;
    }
    if (m >= start && m < end) {
      const t = end === start ? 0 : (m - start) / (end - start);
      return cur[idx] + (next[idx] - cur[idx]) * t;
    }
  }
  return sorted[0][idx];
}

class KessilCard extends HTMLElement {
  static getStubConfig(hass) {
    const light = Object.values(hass.entities || {}).find(
      (e) => e.platform === DOMAIN && e.entity_id.startsWith("light.")
    );
    return { entity: light ? light.entity_id : "" };
  }

  setConfig(config) {
    if (!config || !config.entity || !config.entity.startsWith("light.")) {
      throw new Error("kessil-card: 'entity' must be the light entity of a Kessil group");
    }
    this._config = config;
    this._signature = null;
    if (this._hass) this._render();
  }

  getCardSize() {
    return 7;
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config || this._pm?.editor) return; // the editor works on its own copy
    const sig = this._computeSignature();
    if (sig === this._signature || this._dragging || this._editing()) return;
    this._signature = sig;
    this._render();
  }

  /** True while the user types in the program panel (don't re-render then). */
  _editing() {
    const el = this.shadowRoot?.activeElement;
    return !!el && ((el.tagName === "INPUT" && el.type === "text") || el.tagName === "SELECT");
  }

  // ---- entity lookup ------------------------------------------------------

  _lang() {
    return (this._hass.locale?.language || this._hass.language || "en").startsWith("de") ? "de" : "en";
  }

  _related() {
    const ents = this._hass.entities || {};
    const own = ents[this._config.entity];
    const out = {};
    if (!own || !own.device_id) return out;
    for (const e of Object.values(ents)) {
      if (e.device_id === own.device_id && e.platform === DOMAIN && e.translation_key) {
        out[e.translation_key] = e.entity_id;
      }
    }
    return out;
  }

  _computeSignature() {
    const ids = [this._config.entity, ...Object.values(this._related())];
    const minute = Math.floor(Date.now() / 300000); // re-render every 5 min for the "now" marker
    return JSON.stringify([
      minute,
      this._lang(),
      ids.map((id) => {
        const s = this._hass.states[id];
        return s
          ? [s.state, s.attributes.brightness, s.attributes.programs ? Object.keys(s.attributes.programs) : 0, s.attributes.effect, s.attributes.effect_end]
          : null;
      }),
    ]);
  }

  // ---- service calls -------------------------------------------------------

  _setNumber(entityId, value) {
    this._hass.callService("number", "set_value", { entity_id: entityId, value });
  }

  _selectMode(entityId, option) {
    this._hass.callService("select", "select_option", { entity_id: entityId, option });
  }

  async _action(service, data = {}, withResponse = false) {
    const msg = {
      type: "call_service",
      domain: DOMAIN,
      service,
      service_data: { entity_id: this._config.entity, ...data },
    };
    if (withResponse) msg.return_response = true;
    const result = await this._hass.callWS(msg);
    return result?.response;
  }

  // ---- program panel -------------------------------------------------------

  async _openPrograms() {
    this._pm = { open: true, list: null, edit: null, message: null, imports: null };
    this._render();
    await this._loadPrograms();
  }

  async _loadPrograms() {
    try {
      this._pm.list = await this._action("export_programs", {}, true);
    } catch (err) {
      this._pm.message = { error: true, text: err.message || String(err) };
    }
    this._render();
  }

  /** Run a writing action, then reload the list; show the result. */
  async _write(service, data, success) {
    this._pm.busy = true;
    this._render();
    try {
      await this._action(service, data);
      this._pm.edit = null;
      this._pm.imports = null;
      this._pm.message = { error: false, text: success };
      this._pm.list = await this._action("export_programs", {}, true);
    } catch (err) {
      this._pm.message = { error: true, text: err.message || String(err) };
    }
    this._pm.busy = false;
    if (!this._pm.message?.error) this._pm.editor = null;
    this._render();
  }

  _download() {
    const data = this._pm.list;
    const date = new Date().toISOString().slice(0, 10);
    const type = (data.lamp_type || "programs").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `kessil-${type}-${date}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** Accept a single program ({name, points}) or a backup ({programs: [...]}). */
  async _readImport(file, t) {
    try {
      const data = JSON.parse(await file.text());
      const list = Array.isArray(data.programs) ? data.programs : [data];
      const programs = list.filter((p) => p && Array.isArray(p.points) && p.points.length);
      if (!programs.length) throw new Error(t("Keine Programme in der Datei", "No programs in this file"));
      this._pm.imports = programs.map((p) => ({ name: String(p.name || file.name.replace(/\.json$/i, "")), points: p.points }));
      this._pm.edit = programs.length === 1 ? { kind: "import", index: 0, name: this._pm.imports[0].name } : null;
      this._focused = false;
      this._pm.message = null;
    } catch (err) {
      this._pm.message = { error: true, text: `${t("Datei nicht lesbar", "Cannot read file")}: ${err.message}` };
    }
    this._render();
  }

  // ---- effects -------------------------------------------------------------

  /** Effect buttons for manual mode, with duration and frequency. */
  _effectBar(t, lang, light) {
    const list = light.attributes.effect_list || [];
    if (!list.length) return "";
    const fx = (this._fx ||= { duration: 120, frequency: "often", error: null });
    const running = light.attributes.effect;
    let ends = "";
    if (running && light.attributes.effect_end) {
      ends = new Date(light.attributes.effect_end).toLocaleTimeString(lang === "de" ? "de-DE" : "en-US", { hour: "2-digit", minute: "2-digit" });
    }
    const name = (e) => (EFFECT_NAMES[e] || { de: e, en: e })[lang];
    const option = (v, label, cur) => `<option value="${v}" ${v === cur ? "selected" : ""}>${label}</option>`;
    return `
      <div class="fx-bar">
        <div class="fx-label">${t("Effekt", "Effect")}${running && ends ? ` <span class="fx-until">· ${escapeHtml(name(running))} ${t("bis", "until")} ${ends}</span>` : ""}</div>
        <div class="fx-buttons">
          ${list
            .map(
              (e) => `<button class="fx-btn ${e === running ? "on" : ""}" data-fx="${e}" ${fx.busy ? "disabled" : ""}
                        title="${e === running ? t("Beenden", "Stop") : t("Starten", "Start")}">${EFFECT_ICONS[e] || BOLT_ICON}<span>${escapeHtml(name(e))}</span></button>`
            )
            .join("")}
        </div>
        <div class="fx-opts">
          <label>${t("Dauer", "Duration")}
            <select data-fx-opt="duration">${[[30, "30 s"], [60, "1 min"], [120, "2 min"], [180, "3 min"], [300, "5 min"]].map(([v, l]) => option(v, l, fx.duration)).join("")}</select></label>
          <label>${t("Häufigkeit", "Frequency")}
            <select data-fx-opt="frequency">${[["often", t("häufig", "often")], ["occasionally", t("gelegentlich", "occasionally")], ["rarely", t("selten", "rarely")]].map(([v, l]) => option(v, l, fx.frequency)).join("")}</select></label>
        </div>
        ${fx.error ? `<div class="message err">${escapeHtml(fx.error)}</div>` : ""}
      </div>`;
  }

  _bindEffectBar() {
    const root = this.shadowRoot.querySelector(".fx-bar");
    if (!root) return;
    const fx = this._fx;
    root.querySelectorAll("select[data-fx-opt]").forEach((sel) =>
      sel.addEventListener("change", () => {
        const key = sel.dataset.fxOpt;
        fx[key] = key === "duration" ? Number(sel.value) : sel.value;
      })
    );
    root.querySelectorAll("[data-fx]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const stop = btn.classList.contains("on");
        fx.error = null;
        fx.busy = true;
        this._render();
        try {
          await this._hass.callService(
            DOMAIN,
            stop ? "stop_effect" : "run_effect",
            stop
              ? { entity_id: this._config.entity }
              : { entity_id: this._config.entity, effect: btn.dataset.fx, duration: fx.duration, frequency: fx.frequency }
          );
        } catch (err) {
          fx.error = err.message || String(err);
        }
        fx.busy = false;
        this._render();
      })
    );
  }

  // ---- curve editor --------------------------------------------------------

  /** Channels shown in the editor (index into UI, maximum raw value). */
  _edChannels() {
    const lampType = this._hass.states[this._config.entity]?.attributes.lamp_type;
    const ch = (idx, max, color, de, en) => ({ idx, max, color, label: { de, en } });
    return lampType === "Tuna Sun"
      ? [
          ch(0, 255, "#4fc3f7", "Intensität", "Intensity"),
          ch(1, 255, "#c9b98a", "Farbtemperatur", "Color temperature"),
          ch(3, 100, "#e53935", "Rot", "Red"),
          ch(4, 100, "#f5761a", "Amber", "Amber"),
        ]
      : [
          ch(0, 255, "#4fc3f7", "Intensität", "Intensity"),
          ch(1, lampType === "Refugium" ? 240 : 255, "#c9b98a", "Spektrum", "Spectrum"),
        ];
  }

  _edEffects(t) {
    const tunaBlue = this._hass.states[this._config.entity]?.attributes.lamp_type === "Tuna Blue";
    return [
      [-1, t("Kein Effekt", "No effect")],
      [0, t("Gewitter", "Thunderstorm")],
      [1, t("Wolken", "Clouds")],
      [3, t("Polarlicht", "Aurora")],
      ...(tunaBlue ? [[2, t("Regenbogen", "Rainbow")]] : []),
    ];
  }

  _openEditor(program) {
    const points = program.points
      .map((p) => ({ minutes: p.minutes, UI: [...p.UI], eid: p.eid ?? -1, duration: p.duration ?? 30, freq: p.freq ?? 1 }))
      .sort((a, b) => a.minutes - b.minutes);
    this._pm.editor = {
      name: program.name,
      preset: program.preset,
      points,
      sel: 0,
      ch: 0,
      history: [],
      dirty: false,
      saveAs: program.preset ? `${program.name} 2`.slice(0, MAX_NAME_BYTES) : null,
      confirm: false,
    };
    this._pm.message = null;
    this._pm.edit = null;
    this._pm.imports = null;
    this._edFit();
    this._render();
  }

  /** Visible time range: the program's points plus an hour on each side. */
  _edFit() {
    const ed = this._pm.editor;
    const first = ed.points[0].minutes;
    const last = ed.points[ed.points.length - 1].minutes;
    let a = Math.max(0, Math.floor((first - 60) / 60) * 60);
    let b = Math.min(1440, Math.ceil((last + 60) / 60) * 60);
    if (b - a < 360) {
      a = Math.min(Math.max(0, Math.round((a + b) / 2 / 60) * 60 - 180), 1080);
      b = a + 360;
    }
    ed.range = [a, b];
  }

  /** Remember the current points for undo (call before each change). */
  _edSnap() {
    const ed = this._pm.editor;
    ed.history.push(JSON.stringify(ed.points));
    if (ed.history.length > 50) ed.history.shift();
    ed.dirty = true;
    this._pm.message = null;
  }

  _edError(t) {
    const ed = this._pm.editor;
    if (!ed.points.some((p) => p.UI[0] === 0))
      return t("Mindestens ein Punkt braucht Intensität 0, sonst gehen die Lampen nie aus.", "At least one point needs intensity 0, otherwise the light never goes off.");
    return "";
  }

  _editorHtml(t, lang) {
    const ed = this._pm.editor;
    const message = this._pm.message
      ? `<div class="message ${this._pm.message.error ? "err" : "ok"}">${escapeHtml(this._pm.message.text)}</div>`
      : "";
    const nameCheck = ed.saveAs !== null ? this._nameCheck(ed.saveAs, t) : null;
    const footer = ed.confirm
      ? `<div class="edit danger"><div class="edit-title">${t("Änderungen verwerfen?", "Discard changes?")}</div>
           <div class="buttons"><button class="btn" data-ed="confirm-no">${t("Weiter bearbeiten", "Keep editing")}</button>
           <button class="btn danger" data-ed="confirm-yes">${t("Verwerfen", "Discard")}</button></div></div>`
      : `
        ${ed.saveAs !== null ? `
          <div class="edit">
            <div class="edit-title">${t("Als neues Programm speichern", "Save as a new program")}</div>
            <input type="text" class="name" value="${escapeHtml(ed.saveAs)}" maxlength="64">
            <div class="hint name-hint ${nameCheck.err ? "err" : ""}">${nameCheck.err || nameCheck.note}</div>
          </div>` : ""}
        <div class="buttons">
          <button class="btn" data-ed="undo">${UNDO_ICON}${t("Rückgängig", "Undo")}</button>
          <span class="spacer"></span>
          <button class="btn" data-ed="close">${t("Abbrechen", "Cancel")}</button>
          ${ed.saveAs === null
            ? `<button class="btn" data-ed="save-as">${t("Als neues …", "Save as …")}</button>
               <button class="btn primary" data-ed="save">${t("Speichern", "Save")}</button>`
            : `<button class="btn primary" data-ed="save-new">${t("Speichern", "Save")}</button>`}
        </div>`;
    return `
      <div class="editor">
        <div class="programs-head">
          <span>${ed.preset ? lockInline() : ""}${escapeHtml(ed.name)}</span>
          <button class="icon" data-ed="close" title="${t("Schließen", "Close")}">${CLOSE_ICON}</button>
        </div>
        ${ed.preset ? `<div class="hint">${t("Voreinstellung: Änderungen lassen sich nur als neues Programm speichern.", "Preset: changes can only be saved as a new program.")}</div>` : ""}
        <div class="ed-chart-wrap"><svg class="ed-chart"></svg></div>
        <div class="hint">${t("Kurve antippen, um sie zu wählen. Punkte ziehen: waagerecht = Uhrzeit, senkrecht = Wert. Tippen auf die gewählte Kurve oder eine freie Stelle fügt einen Punkt hinzu.", "Tap a curve to choose it. Drag points: sideways = time, up/down = value. Tap the chosen curve or an empty spot to add a point.")}</div>
        <div class="ed-status"></div>
        ${message}
        <div class="ed-detail"></div>
        ${footer}
      </div>`;
  }

  _bindEditor(t, lang) {
    const root = this.shadowRoot.querySelector(".editor");
    const ed = this._pm.editor;
    const svg = root.querySelector(".ed-chart");
    const channels = this._edChannels();
    const geo = () => {
      const W = svg.clientWidth || 320;
      const H = svg.clientHeight || 220;
      const L = 34, R = 12, T = 24, B = 22;
      const [a, b] = ed.range;
      return {
        W, H, L, R, T, B,
        x: (m) => L + ((m - a) / (b - a)) * (W - L - R),
        y: (p) => T + (1 - p / 100) * (H - T - B),
        min: (px) => a + ((px - L) / (W - L - R)) * (b - a),
        pct: (py) => (1 - (py - T) / (H - T - B)) * 100,
      };
    };
    const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

    const drawChart = () => {
      const g = geo();
      const [a, b] = ed.range;
      const cp = compact(ed.points);
      const grid = [0, 25, 50, 75, 100]
        .map((p) => `<line class="grid" x1="${g.L}" x2="${g.W - g.R}" y1="${g.y(p)}" y2="${g.y(p)}"></line>
                     <text x="${g.L - 6}" y="${g.y(p) + 4}" text-anchor="end">${p}</text>`)
        .join("");
      const step = (b - a) / 60 > 10 || g.W < 420 ? 120 : 60;
      let ticks = "";
      for (let m = Math.ceil(a / step) * step; m <= b; m += step)
        ticks += `<text x="${g.x(m)}" y="${g.H - 6}" text-anchor="middle">${m / 60}</text>`;
      // inactive curves first, the chosen one on top; inactive ones get a wide
      // invisible hit line so a tap chooses them
      const order = channels.map((c, k) => k).filter((k) => k !== ed.ch).concat(ed.ch);
      const series = order
        .map((k) => {
          const c = channels[k];
          const pts = [];
          for (let m = a; m <= b; m += 5) pts.push(`${g.x(m).toFixed(1)},${g.y((valueAt(cp, m % 1440, c.idx + 1) * 100) / c.max).toFixed(1)}`);
          const line = `<polyline points="${pts.join(" ")}" fill="none" stroke="${c.color}" stroke-width="${k === ed.ch ? 2.5 : 1.5}"
                    opacity="${k === ed.ch ? 1 : 0.5}" ${k === ed.ch ? "" : 'stroke-dasharray="4 3"'} pointer-events="none"></polyline>`;
          const hit = k === ed.ch ? "" : `<polyline class="hit" data-ch="${k}" points="${pts.join(" ")}"></polyline>`;
          return line + hit;
        })
        .join("");
      const effects = ed.points
        .filter((p) => p.eid >= 0)
        .map((p) => `<line class="effect" x1="${g.x(p.minutes)}" x2="${g.x(p.minutes)}" y1="${g.T}" y2="${g.y(0)}"></line>
                     <path d="M${g.x(p.minutes) + 1} ${g.T - 18} l-5 9 h4 l-2 7 l7 -10 h-4 l2 -6 z" fill="#f5b301"></path>`)
        .join("");
      const c = channels[ed.ch];
      const sel = ed.points[ed.sel];
      const handles = ed.points
        .map((p, i) => {
          const cx = g.x(p.minutes);
          const cy = g.y((p.UI[c.idx] * 100) / c.max);
          return `<g data-i="${i}" class="handle ${i === ed.sel ? "sel" : ""}">
                    <circle cx="${cx}" cy="${cy}" r="18" fill="transparent"></circle>
                    <circle cx="${cx}" cy="${cy}" r="${i === ed.sel ? 7 : 5}" fill="${i === ed.sel ? c.color : "var(--card-background-color, #fff)"}" stroke="${c.color}" stroke-width="2"></circle>
                  </g>`;
        })
        .join("");
      const guide = sel
        ? `<line class="guide" x1="${g.x(sel.minutes)}" x2="${g.x(sel.minutes)}" y1="${g.T}" y2="${g.y(0)}"></line>
           <text class="guide-label" x="${g.x(sel.minutes)}" y="${g.T - 8}" text-anchor="middle">${fmt(sel.minutes)}</text>`
        : "";
      svg.innerHTML = `${grid}${ticks}${guide}${series}${effects}${handles}`;
    };

    const drawStatus = () => {
      let sum = 0;
      const cp = compact(ed.points);
      for (let m = 0; m < 1440; m++) sum += valueAt(cp, m + 0.5, 1);
      const hours = (sum / 255 / 60).toLocaleString(lang === "de" ? "de-DE" : "en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      const err = this._edError(t);
      root.querySelector(".ed-status").innerHTML = `
        <span class="badge amount">${SUN_ICON}<span>${hours} h</span></span>
        <span class="badge">${ed.points.length}/${MAX_POINTS} ${t("Punkte", "points")}</span>
        ${err ? `<div class="hint err">${err}</div>` : ""}`;
      const undo = root.querySelector('[data-ed="undo"]');
      if (undo) undo.disabled = !ed.history.length;
      const save = root.querySelector('[data-ed="save"]');
      if (save) save.disabled = !!err || !ed.dirty || this._pm.busy;
      const saveNew = root.querySelector('[data-ed="save-new"]');
      if (saveNew) saveNew.disabled = !!err || !!this._nameCheck(ed.saveAs || "", t).err || this._pm.busy;
    };

    const drawDetail = () => {
      const p = ed.points[ed.sel];
      const effects = this._edEffects(t);
      const sliders = channels
        .map((c, k) => `
          <label class="ed-ch ${k === ed.ch ? "active" : ""}">
            <span class="ed-ch-name" data-ed="ch" data-k="${k}"><i class="dot" style="background:${c.color}"></i>${c.label[lang]}</span>
            <input type="range" min="0" max="${c.max}" step="1" value="${p.UI[c.idx]}" data-k="${k}"
                   style="--track:linear-gradient(90deg,#2a2f36,${c.color})">
            <span class="ed-val" data-v="${k}">${Math.round((p.UI[c.idx] * 100) / c.max)} %</span>
          </label>`)
        .join("");
      const durations = [];
      for (let d = 30; d <= 300; d += 30)
        durations.push(`<option value="${d}" ${d === p.duration ? "selected" : ""}>${(d / 60).toLocaleString(lang === "de" ? "de-DE" : "en-US")} min</option>`);
      root.querySelector(".ed-detail").innerHTML = `
        <div class="ed-point-head">
          <button class="icon" data-ed="prev" ${ed.sel === 0 ? "disabled" : ""} title="${t("Vorheriger Punkt", "Previous point")}">${PREV_ICON}</button>
          <span>${t("Punkt", "Point")} ${ed.sel + 1} / ${ed.points.length}</span>
          <button class="icon" data-ed="next" ${ed.sel === ed.points.length - 1 ? "disabled" : ""} title="${t("Nächster Punkt", "Next point")}">${NEXT_ICON}</button>
          <input type="time" class="ed-time" step="300" value="${fmt(p.minutes)}">
          <span class="spacer"></span>
          <button class="icon" data-ed="del" ${ed.points.length <= 2 ? "disabled" : ""} title="${t("Punkt löschen", "Delete point")}">${TRASH_ICON}</button>
        </div>
        ${sliders}
        <div class="ed-effect">
          <select class="ed-eid">${effects.map(([v, l]) => `<option value="${v}" ${v === p.eid ? "selected" : ""}>${l}</option>`).join("")}</select>
          ${p.eid >= 0 ? `
            <select class="ed-dur" title="${t("Dauer", "Duration")}">${durations.join("")}</select>
            <select class="ed-freq" title="${t("Häufigkeit", "Frequency")}">${[t("häufig", "often"), t("gelegentlich", "occasionally"), t("selten", "rarely")].map((l, f) => `<option value="${f}" ${f === p.freq ? "selected" : ""}>${t("Häufigkeit", "Frequency")}: ${l}</option>`).join("")}</select>` : ""}
        </div>`;
      bindDetail();
    };

    const update = (detail = true) => {
      drawChart();
      drawStatus();
      if (detail) drawDetail();
    };

    const bindDetail = () => {
      const det = root.querySelector(".ed-detail");
      const p = ed.points[ed.sel];
      det.querySelectorAll("input[type=range]").forEach((input) => {
        let snapped = false;
        input.addEventListener("input", () => {
          if (!snapped) {
            this._edSnap();
            snapped = true;
          }
          const c = channels[Number(input.dataset.k)];
          p.UI[c.idx] = Number(input.value);
          det.querySelector(`[data-v="${input.dataset.k}"]`).textContent = `${Math.round((p.UI[c.idx] * 100) / c.max)} %`;
          update(false);
        });
        input.addEventListener("change", () => (snapped = false));
      });
      det.querySelector(".ed-time").addEventListener("change", (ev) => {
        const [h, m] = ev.target.value.split(":").map(Number);
        if (!Number.isFinite(h) || !Number.isFinite(m)) return;
        const minutes = Math.min(1435, Math.round((h * 60 + m) / 5) * 5);
        if (ed.points.some((q) => q !== p && q.minutes === minutes)) {
          this._pm.message = { error: true, text: t(`Um ${fmt(minutes)} gibt es schon einen Punkt.`, `There is already a point at ${fmt(minutes)}.`) };
          this._render();
          return;
        }
        this._edSnap();
        p.minutes = minutes;
        ed.points.sort((x, y) => x.minutes - y.minutes);
        ed.sel = ed.points.indexOf(p);
        if (minutes < ed.range[0] || minutes > ed.range[1]) this._edFit();
        this._render();
      });
      det.querySelector(".ed-eid").addEventListener("change", (ev) => {
        this._edSnap();
        p.eid = Number(ev.target.value);
        if (p.eid >= 0 && (p.duration < 30 || p.duration > 300 || p.duration % 30)) p.duration = 300;
        if (p.eid >= 0 && ![0, 1, 2].includes(p.freq)) p.freq = 1;
        update();
      });
      det.querySelector(".ed-dur")?.addEventListener("change", (ev) => {
        this._edSnap();
        p.duration = Number(ev.target.value);
        update(false);
      });
      det.querySelector(".ed-freq")?.addEventListener("change", (ev) => {
        this._edSnap();
        p.freq = Number(ev.target.value);
        update(false);
      });
    };

    // --- chart interaction: drag handles (axis-locked), tap to add a point
    let drag = null;
    svg.addEventListener("pointerdown", (ev) => {
      const rect = svg.getBoundingClientRect();
      const g = geo();
      const curve = ev.target.closest("[data-ch]");
      if (curve) {
        ed.ch = Number(curve.dataset.ch);
        update();
        return;
      }
      const hit = ev.target.closest("[data-i]");
      if (hit) {
        ed.sel = Number(hit.dataset.i);
        drag = { i: ed.sel, x0: ev.clientX, y0: ev.clientY, axis: null };
        svg.setPointerCapture(ev.pointerId);
        this._dragging = true;
        ev.preventDefault();
        update();
        return;
      }
      const minutes = Math.round(g.min(ev.clientX - rect.left) / 5) * 5;
      if (minutes < ed.range[0] || minutes > Math.min(ed.range[1], 1435)) return;
      const existing = ed.points.findIndex((p) => p.minutes === minutes);
      if (existing >= 0) {
        ed.sel = existing;
        update();
        return;
      }
      if (ed.points.length >= MAX_POINTS) {
        this._pm.message = { error: true, text: t(`Höchstens ${MAX_POINTS} Punkte pro Programm.`, `At most ${MAX_POINTS} points per program.`) };
        this._render();
        return;
      }
      this._edSnap();
      const cp = compact(ed.points);
      const point = { minutes, UI: [0, 1, 2, 3, 4].map((k) => Math.round(valueAt(cp, minutes, k + 1))), eid: -1, duration: 30, freq: 1 };
      ed.points.push(point);
      ed.points.sort((a, b) => a.minutes - b.minutes);
      ed.sel = ed.points.indexOf(point);
      update();
    });
    svg.addEventListener("pointermove", (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x0;
      const dy = ev.clientY - drag.y0;
      if (!drag.axis) {
        if (Math.hypot(dx, dy) < 6) return;
        drag.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        this._edSnap();
      }
      const rect = svg.getBoundingClientRect();
      const g = geo();
      const p = ed.points[drag.i];
      if (drag.axis === "x") {
        const lo = Math.max(drag.i > 0 ? ed.points[drag.i - 1].minutes + 5 : 0, ed.range[0]);
        const hi = Math.min(drag.i < ed.points.length - 1 ? ed.points[drag.i + 1].minutes - 5 : 1435, ed.range[1]);
        p.minutes = Math.min(hi, Math.max(lo, Math.round(g.min(ev.clientX - rect.left) / 5) * 5));
      } else {
        const c = channels[ed.ch];
        const pctv = Math.min(100, Math.max(0, g.pct(ev.clientY - rect.top)));
        p.UI[c.idx] = Math.round((pctv * c.max) / 100);
      }
      update();
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      this._dragging = false;
      const ed2 = this._pm?.editor;
      if (ed2) {
        const [a, b] = ed2.range;
        const first = ed2.points[0].minutes;
        const last = ed2.points[ed2.points.length - 1].minutes;
        if (first - a < 30 || b - last < 30) {
          this._edFit();
          update();
        }
      }
    };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", end);
    if (!this._edResize) {
      this._edResize = new ResizeObserver(() => this._pm?.editor && this._edRedraw?.());
    }
    this._edResize.disconnect();
    this._edResize.observe(svg);
    this._edRedraw = () => update(false);

    // --- buttons
    const nameInput = root.querySelector("input.name");
    if (nameInput) {
      const hint = root.querySelector(".name-hint");
      nameInput.addEventListener("input", () => {
        ed.saveAs = nameInput.value;
        const check = this._nameCheck(nameInput.value, t);
        hint.textContent = check.err || check.note;
        hint.classList.toggle("err", !!check.err);
        drawStatus();
      });
      nameInput.addEventListener("keydown", (ev) => {
        const btn = root.querySelector('[data-ed="save-new"]');
        if (ev.key === "Enter" && btn && !btn.disabled) btn.click();
      });
    }
    // One delegated handler: the point detail is redrawn often, its buttons with it.
    root.addEventListener("click", (ev) => {
        const btn = ev.target.closest("[data-ed]");
        if (!btn || btn.disabled) return;
        switch (btn.dataset.ed) {
          case "ch":
            ed.ch = Number(btn.dataset.k);
            break;
          case "prev":
            ed.sel = Math.max(0, ed.sel - 1);
            break;
          case "next":
            ed.sel = Math.min(ed.points.length - 1, ed.sel + 1);
            break;
          case "del":
            if (ed.points.length <= 2) return;
            this._edSnap();
            ed.points.splice(ed.sel, 1);
            ed.sel = Math.min(ed.sel, ed.points.length - 1);
            break;
          case "undo":
            if (!ed.history.length) return;
            ed.points = JSON.parse(ed.history.pop());
            ed.sel = Math.min(ed.sel, ed.points.length - 1);
            ed.dirty = ed.history.length > 0;
            break;
          case "close":
            if (ed.dirty) ed.confirm = true;
            else this._pm.editor = null;
            break;
          case "confirm-no":
            ed.confirm = false;
            break;
          case "confirm-yes":
            this._pm.editor = null;
            break;
          case "save-as":
            ed.saveAs = `${ed.name} 2`.slice(0, MAX_NAME_BYTES);
            this._focused = false;
            break;
          case "save":
            this._edSave(ed.name, t);
            return;
          case "save-new":
            this._edSave(ed.saveAs.trim(), t);
            return;
        }
        this._render();
    });
    if (nameInput && !this._focused) {
      nameInput.focus();
      nameInput.select();
      this._focused = true;
    }
    update();
  }

  _edSave(name, t) {
    const ed = this._pm.editor;
    const points = ed.points.map((p) => ({ minutes: p.minutes, UI: p.UI, eid: p.eid, duration: p.duration, freq: p.freq }));
    this._write("save_program", { name, points }, t(`„${name}“ gespeichert`, `"${name}" saved`));
  }

  /** Validate a program name for the current edit; also used while typing. */
  _nameCheck(value, t) {
    const pm = this._pm;
    const programs = pm.list?.programs || [];
    const name = value.trim();
    const bytes = nameBytes(value);
    const same = programs.find((p) => p.name === name);
    const own = pm.edit?.kind === "rename" ? programs[pm.edit.index]?.name : null;
    let err = "";
    if (!name) err = t("Name fehlt", "Name missing");
    else if (bytes > MAX_NAME_BYTES)
      err = t(`Name zu lang (${bytes}/${MAX_NAME_BYTES} Bytes)`, `Name too long (${bytes}/${MAX_NAME_BYTES} bytes)`);
    else if (same?.preset) err = t("Name einer Voreinstellung", "Name of a preset");
    else if (same && pm.edit?.kind === "rename" && name !== own) err = t("Name schon vergeben", "Name already in use");
    else if (pm.edit?.kind === "import" && pm.imports[pm.edit.index].points.length > MAX_POINTS)
      err = t(`Höchstens ${MAX_POINTS} Punkte`, `At most ${MAX_POINTS} points`);
    const note = !err && same && name !== own ? t("Überschreibt das vorhandene Programm", "Overwrites the existing program") : "";
    return { err, note };
  }

  _programPanel(t, runningPid) {
    const pm = this._pm;
    const list = pm.list?.programs;
    const lock = `<span class="lock" title="${t("Voreinstellung – nicht änderbar", "Preset – read-only")}">${LOCK_ICON}</span>`;
    const programs = list || [];
    const nameField = (value) => {
      const check = this._nameCheck(value, t);
      return {
        ok: !check.err,
        html: `<input type="text" class="name" value="${escapeHtml(value)}" maxlength="64">
               <div class="hint name-hint ${check.err ? "err" : ""}">${check.err || check.note}</div>`,
      };
    };
    const editRow = (title, field, saveLabel, extra = "") => `
      <div class="edit">
        <div class="edit-title">${title}</div>
        ${field.html}
        ${extra}
        <div class="buttons">
          <button class="btn" data-pm="cancel">${t("Abbrechen", "Cancel")}</button>
          <button class="btn primary" data-pm="save" ${field.ok && !pm.busy ? "" : "disabled"}>${saveLabel}</button>
        </div>
      </div>`;

    const rows = programs
      .map((p, i) => {
        const running = p.pid === runningPid;
        const e = pm.edit;
        if (e && e.index === i && e.kind === "rename") {
          return editRow(t("Umbenennen", "Rename"), nameField(e.name), t("Speichern", "Save"));
        }
        if (e && e.index === i && e.kind === "copy") {
          return editRow(
            t(`„${escapeHtml(p.name)}“ duplizieren`, `Duplicate "${escapeHtml(p.name)}"`),
            nameField(e.name),
            t("Duplizieren", "Duplicate")
          );
        }
        if (e && e.index === i && e.kind === "delete") {
          return `
            <div class="edit danger">
              <div class="edit-title">${t(`„${escapeHtml(p.name)}“ aus dem Dongle löschen?`, `Delete "${escapeHtml(p.name)}" from the dongle?`)}</div>
              <div class="buttons">
                <button class="btn" data-pm="cancel">${t("Abbrechen", "Cancel")}</button>
                <button class="btn danger" data-pm="save" ${pm.busy ? "disabled" : ""}>${t("Löschen", "Delete")}</button>
              </div>
            </div>`;
        }
        const del = running
          ? `<button class="icon" disabled title="${t("Läuft gerade – erst anderen Modus wählen", "Running – choose another mode first")}">${TRASH_ICON}</button>`
          : `<button class="icon" data-pm="delete" data-i="${i}" title="${t("Löschen", "Delete")}">${TRASH_ICON}</button>`;
        return `
          <div class="row">
            <div class="row-name">${p.preset ? lock : ""}<span>${escapeHtml(p.name)}</span>
              ${running ? `<span class="tag">${t("läuft", "running")}</span>` : ""}</div>
            <div class="row-meta">${p.points.length} ${t("Punkte", "points")}</div>
            <div class="row-actions">
              <button class="icon" data-pm="curve" data-i="${i}" title="${p.preset ? t("Kurve ansehen / als neues Programm bearbeiten", "View curve / edit as a new program") : t("Kurve bearbeiten", "Edit curve")}">${CURVE_ICON}</button>
              ${p.preset ? "" : `<button class="icon" data-pm="rename" data-i="${i}" title="${t("Umbenennen", "Rename")}">${PENCIL_ICON}</button>`}
              <button class="icon" data-pm="copy" data-i="${i}" title="${t("Duplizieren", "Duplicate")}">${COPY_ICON}</button>
              ${p.preset ? "" : del}
            </div>
          </div>`;
      })
      .join("");

    let imports = "";
    if (pm.imports) {
      const e = pm.edit;
      if (e && e.kind === "import") {
        const prog = pm.imports[e.index];
        const field = nameField(e.name);
        const preview = this._curveSvg(compact(prog.points), prog.name, t, { now: false });
        imports = editRow(
          t("Importieren", "Import"),
          field,
          t("Im Dongle speichern", "Save to dongle"),
          `${preview}<div class="hint">${prog.points.length} ${t("Punkte", "points")}</div>`
        );
      } else {
        imports = `
          <div class="edit">
            <div class="edit-title">${t("Programme in der Datei", "Programs in the file")}</div>
            ${pm.imports
              .map(
                (p, i) => `
              <div class="row">
                <div class="row-name"><span>${escapeHtml(p.name)}</span></div>
                <div class="row-meta">${p.points.length} ${t("Punkte", "points")}</div>
                <div class="row-actions"><button class="btn" data-pm="pick" data-i="${i}">${t("Importieren", "Import")}</button></div>
              </div>`
              )
              .join("")}
            <div class="buttons"><button class="btn" data-pm="cancel">${t("Schließen", "Close")}</button></div>
          </div>`;
      }
    }

    const message = pm.message
      ? `<div class="message ${pm.message.error ? "err" : "ok"}">${escapeHtml(pm.message.text)}</div>`
      : "";
    return `
      <div class="programs">
        <div class="programs-head">
          <span>${t("Programme im Dongle", "Programs in the dongle")}${pm.list ? ` · ${escapeHtml(pm.list.lamp_type)}` : ""}</span>
          <button class="icon" data-pm="close" title="${t("Schließen", "Close")}">${CLOSE_ICON}</button>
        </div>
        ${message}
        ${list ? rows : `<div class="hint">${pm.message ? "" : t("Lade …", "Loading …")}</div>`}
        ${imports}
        <div class="buttons footer">
          <button class="btn" data-pm="download" ${list ? "" : "disabled"}>${DOWNLOAD_ICON}${t("Sicherung herunterladen", "Download backup")}</button>
          <button class="btn" data-pm="import" ${list ? "" : "disabled"}>${UPLOAD_ICON}${t("Aus Datei importieren", "Import from file")}</button>
          <input type="file" accept=".json,application/json" hidden>
        </div>
      </div>`;
  }

  _bindProgramPanel(t) {
    const root = this.shadowRoot.querySelector(".programs");
    if (!root) return;
    const pm = this._pm;
    const programs = pm.list?.programs || [];
    const nameInput = root.querySelector("input.name");
    if (nameInput) {
      const hint = root.querySelector(".name-hint");
      const save = root.querySelector('[data-pm="save"]');
      nameInput.addEventListener("input", () => {
        pm.edit.name = nameInput.value;
        const check = this._nameCheck(nameInput.value, t);
        hint.textContent = check.err || check.note;
        hint.classList.toggle("err", !!check.err);
        save.disabled = !!check.err || pm.busy;
      });
      nameInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !save.disabled) save.click();
        if (ev.key === "Escape") root.querySelector('[data-pm="cancel"]').click();
      });
      if (!this._focused) {
        nameInput.focus();
        nameInput.select();
        this._focused = true;
      }
    }
    const fileInput = root.querySelector("input[type=file]");
    fileInput.addEventListener("change", () => {
      if (fileInput.files[0]) this._readImport(fileInput.files[0], t);
    });
    root.querySelectorAll("[data-pm]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.i);
        const p = programs[i];
        const e = pm.edit;
        pm.message = null;
        switch (btn.dataset.pm) {
          case "close":
            this._pm = null;
            break;
          case "curve":
            this._openEditor(p);
            return;
          case "rename":
            pm.edit = { kind: "rename", index: i, name: p.name };
            this._focused = false;
            break;
          case "copy":
            pm.edit = { kind: "copy", index: i, name: `${p.name} 2`.slice(0, MAX_NAME_BYTES) };
            this._focused = false;
            break;
          case "delete":
            pm.edit = { kind: "delete", index: i };
            break;
          case "pick":
            pm.edit = { kind: "import", index: i, name: pm.imports[i].name };
            this._focused = false;
            break;
          case "cancel":
            if (e?.kind === "import" && pm.imports.length > 1) pm.edit = null;
            else {
              pm.edit = null;
              if (e?.kind === "import" || !e) pm.imports = null;
            }
            break;
          case "download":
            this._download();
            return;
          case "import":
            fileInput.value = "";
            fileInput.click();
            return;
          case "save": {
            const name = (nameInput ? nameInput.value : e.name || "").trim();
            if (e.kind === "rename") {
              const old = programs[e.index].name;
              if (name === old) pm.edit = null;
              else this._write("rename_program", { program: old, new_name: name }, t(`Umbenannt in „${name}“`, `Renamed to "${name}"`));
            } else if (e.kind === "copy") {
              this._write("save_program", { name, points: programs[e.index].points }, t(`„${name}“ gespeichert`, `"${name}" saved`));
            } else if (e.kind === "import") {
              this._write("save_program", { name, points: pm.imports[e.index].points }, t(`„${name}“ gespeichert`, `"${name}" saved`));
            } else if (e.kind === "delete") {
              const old = programs[e.index].name;
              this._write("delete_program", { program: old }, t(`„${old}“ gelöscht`, `"${old}" deleted`));
            }
            return;
          }
        }
        this._render();
      })
    );
  }

  // ---- rendering -----------------------------------------------------------

  _render() {
    const hass = this._hass;
    const lang = this._lang();
    const t = (de, en) => (lang === "de" ? de : en);
    const light = hass.states[this._config.entity];
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });

    if (!light) {
      this.shadowRoot.innerHTML = `<ha-card><div class="warn">${t("Entität nicht gefunden", "Entity not found")}: ${this._config.entity}</div></ha-card>`;
      return;
    }

    const related = this._related();
    const modeState = related.mode ? hass.states[related.mode] : null;
    const name = this._config.name || light.attributes.friendly_name || "Kessil";
    const isManual = modeState ? modeState.state === "manual" : !!light.attributes.manual;
    const programs = modeState?.attributes.programs || {};
    const modeLabel = (opt) => (opt === "manual" ? t("Manuell", "Manual") : opt);

    // percent value of a channel; intensity falls back to the light's brightness
    const percentOf = (key) => {
      const st = related[key] ? hass.states[related[key]] : null;
      const v = st ? Number(st.state) : NaN;
      if (Number.isFinite(v)) return v;
      if (key === "intensity") return pct(light.state === "on" ? light.attributes.brightness || 0 : 0);
      return 0;
    };

    // Curve: the running program, or in manual mode a constant line at the current values.
    let curve = null;
    let curveName = null;
    if (isManual) {
      const raw = (key) => Math.round((percentOf(key) * 255) / 100);
      curve = [[0, raw("intensity"), raw("color"), 0, 0, 0]];
      curveName = t("Manuell (konstant)", "Manual (constant)");
    } else if (modeState && programs[modeState.state]) {
      curve = programs[modeState.state];
      curveName = modeState.state;
    }

    const kelvin = KELVIN_RANGES[light.attributes.lamp_type] || null;
    const fmtK = (k) => `${k} K`;
    const sliders = CHANNELS.filter((c) => (related[c.key] && hass.states[related[c.key]]) || c.key === "intensity")
      .map((c) => {
        const st = related[c.key] ? hass.states[related[c.key]] : null;
        const v = percentOf(c.key);
        return `
          <div class="slider">
            <div class="slider-head"><span>${c.label[lang]}</span><span class="val" data-val="${c.key}">${v} %</span></div>
            <input type="range" min="0" max="100" step="1" value="${v}" data-key="${c.key}"
                   style="--track:${c.track}" ${st && st.state === "unavailable" ? "disabled" : ""}>
            ${c.kelvin && kelvin ? `<div class="slider-ends"><span>warm · ${fmtK(kelvin[0])}</span><span>${fmtK(kelvin[1])} · ${t("kühl", "cool")}</span></div>` : ""}
          </div>`;
      })
      .join("");

    const modes = modeState
      ? modeState.attributes.options
          .map(
            (opt) =>
              `<button class="chip ${opt === modeState.state ? "active" : ""}" data-option="${encodeURIComponent(opt)}">${escapeHtml(modeLabel(opt))}</button>`
          )
          .join("")
      : "";

    this.shadowRoot.innerHTML = `
      <style>${STYLE}</style>
      <ha-card>
        <div class="header">
          <div class="title">${escapeHtml(name)}</div>
          ${curve ? this._lightAmountBadge(curve, lang, t) : ""}
        </div>

        ${modes ? `<div class="modes">${modes}<span class="mode-tools">
          <button class="icon ${this._pm ? "active" : ""}" data-open-programs title="${t("Programme verwalten", "Manage programs")}">${PENCIL_ICON}</button></span></div>` : ""}

        ${this._pm?.editor ? this._editorHtml(t, lang) : `
        ${curve ? this._curveSvg(curve, curveName, t) : ""}

        ${this._pm ? this._programPanel(t, isManual ? null : modeState?.attributes.program_id) : `<div class="sliders">${sliders}</div>${isManual ? this._effectBar(t, lang, light) : ""}`}`}
      </ha-card>`;

    this.shadowRoot.querySelector("[data-open-programs]")?.addEventListener("click", () => {
      if (this._pm) {
        this._pm = null;
        this._render();
      } else this._openPrograms();
    });
    this._bindEffectBar();
    if (this._pm?.editor) this._bindEditor(t, lang);
    else if (this._pm) this._bindProgramPanel(t);

    this.shadowRoot.querySelectorAll("input[type=range]").forEach((input) => {
      const key = input.dataset.key;
      const label = this.shadowRoot.querySelector(`[data-val="${key}"]`);
      input.addEventListener("pointerdown", () => (this._dragging = true));
      input.addEventListener("pointerup", () => (this._dragging = false));
      input.addEventListener("input", () => (label.textContent = `${input.value} %`));
      input.addEventListener("change", () => {
        this._dragging = false;
        const value = Number(input.value);
        if (related[key]) {
          this._setNumber(related[key], value);
        } else if (key === "intensity") {
          // older setups without the intensity number entity
          this._hass.callService("light", "turn_on", {
            entity_id: this._config.entity,
            brightness: Math.max(1, Math.round((value * 255) / 100)),
          });
        }
      });
    });
    this.shadowRoot.querySelectorAll(".chip").forEach((btn) =>
      btn.addEventListener("click", () => {
        const opt = decodeURIComponent(btn.dataset.option);
        if (opt !== modeState.state) this._selectMode(related.mode, opt);
      })
    );
  }

  /** Daily light amount = hours at full intensity (integral of intensity over 24 h). */
  _lightAmountBadge(points, lang, t) {
    let sum = 0;
    for (let m = 0; m < 1440; m++) sum += valueAt(points, m + 0.5, 1);
    const hours = sum / 255 / 60;
    const text = hours.toLocaleString(lang === "de" ? "de-DE" : "en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const tip = t(
      `Tageslichtmenge: entspricht ${text} Stunden bei voller Intensität`,
      `Daily light amount: equals ${text} hours at full intensity`
    );
    return `<div class="badge amount" title="${escapeHtml(tip)}">${SUN_ICON}<span>${text} h</span></div>`;
  }

  _curveSvg(points, name, t, { now: showNow = true } = {}) {
    const W = 300;
    const H = 90;
    const PAD = 4;
    const x = (m) => PAD + (m / 1440) * (W - 2 * PAD);
    const y = (raw) => H - PAD - (raw / 255) * (H - 2 * PAD);
    const series = (idx) => {
      const pts = [];
      for (let m = 0; m <= 1440; m += 10) pts.push(`${x(m).toFixed(1)},${y(valueAt(points, m % 1440, idx)).toFixed(1)}`);
      return pts.join(" ");
    };
    const now = new Date();
    const minute = now.getHours() * 60 + now.getMinutes();
    const nowVal = valueAt(points, minute, 1);
    const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    const effectPoints = points.filter((p) => p.length > 6 && p[6] >= 0);
    const effectLabel = (p) =>
      `${p[6] === 0 ? t("Gewitter", "Thunderstorm") : `${t("Effekt", "Effect")} ${p[6]}`} ${fmt(p[0])}`;
    // dashed marker lines inside the (non-uniformly scaled) chart ...
    const effectLines = effectPoints
      .map((p) => `<line class="effect" x1="${x(p[0])}" x2="${x(p[0])}" y1="${PAD}" y2="${y(0)}"></line>`)
      .join("");
    // ... and undistorted cloud-with-lightning icons positioned on top in HTML
    const effectIcons = effectPoints
      .map(
        (p) => `<div class="effect-icon" style="left:${((x(p[0]) / W) * 100).toFixed(2)}%" title="${escapeHtml(effectLabel(p))}">${STORM_ICON}</div>`
      )
      .join("");
    const ticks = [0, 6, 12, 18, 24]
      .map((h) => `<text x="${x(h * 60)}" y="${H + 12}" text-anchor="middle">${h}</text>`)
      .join("");

    return `
      <div class="curve">
        <div class="curve-head">
          <span>${t("Tageskurve", "Daily curve")}: ${escapeHtml(name)}</span>
          <span class="legend"><i class="l-int"></i>${t("Intensität", "Intensity")} <i class="l-col"></i>${this._related().color ? t("Farbtemperatur", "Color temp.") : t("Spektrum", "Spectrum")}</span>
        </div>
        <div class="chart">
        ${effectIcons}
        <svg viewBox="0 0 ${W} ${H + 16}" preserveAspectRatio="none">
          <line class="grid" x1="${PAD}" x2="${W - PAD}" y1="${y(0)}" y2="${y(0)}"></line>
          <line class="grid" x1="${PAD}" x2="${W - PAD}" y1="${y(255)}" y2="${y(255)}"></line>
          <polyline class="s-col" points="${series(2)}"></polyline>
          <polygon class="s-int-fill" points="${x(0)},${y(0)} ${series(1)} ${x(1440)},${y(0)}"></polygon>
          <polyline class="s-int" points="${series(1)}"></polyline>
          ${effectLines}
          ${showNow ? `<line class="now" x1="${x(minute)}" x2="${x(minute)}" y1="${PAD}" y2="${y(0)}"></line>
          <circle class="now-dot" cx="${x(minute)}" cy="${y(nowVal)}" r="3"></circle>` : ""}
          ${ticks}
        </svg>
        </div>
      </div>`;
  }
}

const SUN_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.5" fill="currentColor"/>
  <g stroke="currentColor" stroke-width="2" stroke-linecap="round">
    <path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>
  </g></svg>`;

// Cloud with lightning bolt (original drawing), used to mark the thunderstorm effect.
const STORM_ICON = `<svg viewBox="0 0 24 22" aria-hidden="true">
  <path d="M6.5 13.5a4.2 4.2 0 0 1-.4-8.38A5.6 5.6 0 0 1 16.9 4.3a4 4 0 0 1 .9 7.9 3 3 0 0 1-.8 1.3z"
        fill="var(--secondary-text-color, #8a8a8a)" opacity="0.9"/>
  <path d="M12.2 10.5 8.8 16.2h2.7l-1.3 5.3 4.9-7h-2.8l1.6-4z" fill="#f5b301"
        stroke="var(--card-background-color, #fff)" stroke-width="0.8" stroke-linejoin="round"/>
</svg>`;

const BOLT_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.5 2 5 13.5h5.5L9 22l9.5-12.5H13z" fill="currentColor"/></svg>`;
const CLOUD_ICON = `<svg viewBox="0 0 24 22" aria-hidden="true"><path d="M6.5 18a4.6 4.6 0 0 1-.5-9.17A6.1 6.1 0 0 1 17.7 7.5 4.4 4.4 0 0 1 18 18z"
  fill="var(--secondary-text-color, #8a8a8a)" opacity="0.85"/></svg>`;
const AURORA_ICON = `<svg viewBox="0 0 24 22" aria-hidden="true" fill="none" stroke-linecap="round" stroke-width="2.2">
  <path d="M2 15c4-6 7 2 11-4s6-3 9-6" stroke="#3ddc97"/><path d="M2 19c4-5 7 1 11-3s6-2 9-4" stroke="#7c6cf2" opacity="0.85"/></svg>`;
const RAINBOW_ICON = `<svg viewBox="0 0 24 22" aria-hidden="true" fill="none" stroke-width="2.2">
  <path d="M3 18a9 9 0 0 1 18 0" stroke="#e53935"/><path d="M6 18a6 6 0 0 1 12 0" stroke="#fdd835"/><path d="M9 18a3 3 0 0 1 6 0" stroke="#1e88e5"/></svg>`;
const EFFECT_NAMES = {
  thunderstorm: { de: "Gewitter", en: "Thunderstorm" },
  clouds: { de: "Wolken", en: "Clouds" },
  aurora: { de: "Polarlicht", en: "Aurora" },
  rainbow: { de: "Regenbogen", en: "Rainbow" },
};
const svgIcon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" fill="currentColor"/></svg>`;
// Simple original glyphs (pencil, copy, trash, lock, close, download, upload).
const PENCIL_ICON = svgIcon("M4 17.2V20h2.8L17.6 9.2l-2.8-2.8zM19.7 7.1a1 1 0 0 0 0-1.4l-1.4-1.4a1 1 0 0 0-1.4 0l-1.2 1.2 2.8 2.8z");
const COPY_ICON = svgIcon("M8 3h10a2 2 0 0 1 2 2v12h-2V5H8zm-3 4h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zm0 2v10h9V9z");
const TRASH_ICON = svgIcon("M9 3h6l1 1h4v2H4V4h4zM6 8h12l-1 12a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2zm3 2v9h2v-9zm4 0v9h2v-9z");
const LOCK_ICON = svgIcon("M7 10V8a5 5 0 0 1 10 0v2h1a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zm2 0h6V8a3 3 0 0 0-6 0z");
const CURVE_ICON = svgIcon("M3 19h18v2H3zM4 16.5l4.6-6.4 3.5 3 4.4-7.1 3.2 2.3-1.1 1.6-1.6-1.1-4.5 7.3-3.6-3.1-3.3 4.6z");
const UNDO_ICON = svgIcon("M12.5 8c-2.6 0-5 1-6.8 2.6L3 8v7h7l-2.9-2.9A7.5 7.5 0 0 1 19.2 16l1.9-.6A9.5 9.5 0 0 0 12.5 8z");
const PREV_ICON = svgIcon("M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12z");
const NEXT_ICON = svgIcon("M8.6 16.6 10 18l6-6-6-6-1.4 1.4 4.6 4.6z");
const lockInline = () => `<span class="lock">${LOCK_ICON}</span> `;
const CLOSE_ICON = svgIcon("M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4z");
const DOWNLOAD_ICON = svgIcon("M11 4h2v8.2l3.3-3.3 1.4 1.4L12 16l-5.7-5.7 1.4-1.4 3.3 3.3zM5 18h14v2H5z");
const UPLOAD_ICON = svgIcon("M11 16h2V7.8l3.3 3.3 1.4-1.4L12 4 6.3 9.7l1.4 1.4L11 7.8zM5 18h14v2H5z");

const EFFECT_ICONS = { thunderstorm: STORM_ICON, clouds: CLOUD_ICON, aurora: AURORA_ICON, rainbow: RAINBOW_ICON };

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const STYLE = `
  ha-card { padding: 16px; }
  .warn { color: var(--error-color, #db4437); }
  .header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title { font-size: 1.2em; font-weight: 500; color: var(--primary-text-color); }
  .badge { font-size: 0.8em; padding: 2px 10px; border-radius: 12px; white-space: nowrap;
           background: var(--secondary-background-color); color: var(--secondary-text-color); }
  .badge.amount { display: inline-flex; align-items: center; gap: 5px; background: rgba(245,179,1,0.15);
                  color: #c98a00; font-variant-numeric: tabular-nums; cursor: help; }
  .badge.amount svg { width: 15px; height: 15px; }

  .sliders { display: grid; gap: 10px; margin-top: 16px; }
  .slider-head { display: flex; justify-content: space-between; font-size: 0.9em; color: var(--secondary-text-color); }
  .slider-head .val { color: var(--primary-text-color); font-variant-numeric: tabular-nums; }
  .slider-ends { display: flex; justify-content: space-between; font-size: 0.75em; color: var(--secondary-text-color); margin-top: 2px; }
  input[type=range] { -webkit-appearance: none; appearance: none; width: 100%; height: 10px; border-radius: 5px;
                      background: var(--track); margin: 6px 0 0; outline: none; }
  input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; border-radius: 50%;
                      background: var(--card-background-color, #fff); border: 2px solid var(--primary-text-color); cursor: pointer; }
  input[type=range]::-moz-range-thumb { width: 18px; height: 18px; border-radius: 50%;
                      background: var(--card-background-color, #fff); border: 2px solid var(--primary-text-color); cursor: pointer; }
  input[type=range]:disabled { opacity: 0.4; }

  .modes { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
  .chip { border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color);
          border-radius: 16px; padding: 4px 12px; font: inherit; font-size: 0.9em; cursor: pointer; }
  .chip.active { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }

  .curve { margin-top: 16px; }
  .curve-head { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px;
                font-size: 0.85em; color: var(--secondary-text-color); margin-bottom: 4px; }
  .legend i { display: inline-block; width: 10px; height: 3px; margin: 0 4px 2px 8px; vertical-align: middle; }
  .legend .l-int { background: #4fc3f7; }
  .legend .l-col { background: #c9b98a; }
  .curve svg { width: 100%; height: 110px; overflow: visible; }
  .curve text { font-size: 9px; fill: var(--secondary-text-color); }
  .curve .grid { stroke: var(--divider-color, rgba(127,127,127,0.25)); stroke-width: 0.5; }
  .curve .s-int { fill: none; stroke: #4fc3f7; stroke-width: 1.8; vector-effect: non-scaling-stroke; }
  .curve .s-int-fill { fill: rgba(79,195,247,0.15); stroke: none; }
  .curve .s-col { fill: none; stroke: #c9b98a; stroke-width: 1.2; stroke-dasharray: 3 2; vector-effect: non-scaling-stroke; }
  .curve .now { stroke: var(--primary-text-color); stroke-width: 1; stroke-dasharray: 2 2; vector-effect: non-scaling-stroke; }
  .curve .now-dot { fill: var(--primary-text-color); }
  .curve .chart { position: relative; padding-top: 22px; }
  .curve .effect { stroke: #f5b301; stroke-width: 1; stroke-dasharray: 1 2; vector-effect: non-scaling-stroke; opacity: 0.7; }
  .curve .effect-icon { position: absolute; top: 0; width: 24px; height: 22px; transform: translateX(-50%); }
  .curve .effect-icon svg { width: 100%; height: 100%; display: block; }

  .mode-tools { margin-left: auto; display: inline-flex; gap: 2px; }
  .fx-bar { margin-top: 16px; }
  .fx-label { font-size: 0.9em; color: var(--secondary-text-color); }
  .fx-until { color: #c98a00; }
  .fx-buttons { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .fx-btn { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: 0.85em; cursor: pointer;
            border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color);
            border-radius: 16px; padding: 4px 12px 4px 8px; }
  .fx-btn svg { width: 22px; height: 20px; }
  .fx-btn.on { border-color: #f5b301; background: rgba(245,179,1,0.16); }
  .fx-btn:disabled { opacity: 0.5; cursor: default; }
  .fx-opts { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 0.8em; color: var(--secondary-text-color); }
  .fx-opts label { display: inline-flex; align-items: center; gap: 6px; }
  .fx-opts select { font: inherit; padding: 2px 4px; border-radius: 6px; border: 1px solid var(--divider-color);
                    background: var(--card-background-color, #fff); color: var(--primary-text-color); }
  button.icon { border: none; background: none; color: var(--secondary-text-color); padding: 4px; border-radius: 50%;
                width: 30px; height: 30px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
  button.icon svg { width: 18px; height: 18px; }
  button.icon:hover:not(:disabled), button.icon.active { background: var(--secondary-background-color); color: var(--primary-text-color); }
  button.icon:disabled { opacity: 0.3; cursor: default; }

  .programs { margin-top: 16px; border-top: 1px solid var(--divider-color); padding-top: 8px; }
  .programs-head { display: flex; justify-content: space-between; align-items: center;
                   font-size: 0.9em; font-weight: 500; color: var(--primary-text-color); }
  .row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 8px;
         padding: 4px 0; border-bottom: 1px solid var(--divider-color); min-height: 38px; }
  .row:last-of-type { border-bottom: none; }
  .row-name { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--primary-text-color); }
  .row-name span:not(.tag):not(.lock) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-meta { font-size: 0.8em; color: var(--secondary-text-color); white-space: nowrap; }
  .row-actions { display: flex; }
  .lock { color: var(--secondary-text-color); display: inline-flex; }
  .lock svg { width: 14px; height: 14px; }
  .tag { font-size: 0.72em; padding: 1px 7px; border-radius: 8px; background: var(--primary-color);
         color: var(--text-primary-color, #fff); }
  .edit { margin: 6px 0; padding: 10px; border-radius: 8px; background: var(--secondary-background-color); }
  .edit.danger { background: rgba(219,68,55,0.1); }
  .edit-title { font-size: 0.9em; margin-bottom: 6px; color: var(--primary-text-color); }
  .edit .row { border-bottom: none; }
  .edit .curve { margin-top: 8px; }
  input.name { width: 100%; box-sizing: border-box; font: inherit; padding: 6px 8px; border-radius: 6px;
               border: 1px solid var(--divider-color); background: var(--card-background-color, #fff);
               color: var(--primary-text-color); }
  .hint { font-size: 0.8em; color: var(--secondary-text-color); margin-top: 4px; }
  .hint.err, .message.err { color: var(--error-color, #db4437); }
  .message { font-size: 0.85em; margin: 6px 0; }
  .message.ok { color: var(--success-color, #43a047); }
  .buttons { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 8px; }
  .buttons.footer { justify-content: flex-start; margin-top: 12px; }
  .btn { display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: 0.85em; cursor: pointer;
         border: 1px solid var(--divider-color); background: var(--card-background-color, #fff);
         color: var(--primary-text-color); border-radius: 16px; padding: 5px 12px; }
  .btn svg { width: 16px; height: 16px; }
  .btn.primary { background: var(--primary-color); border-color: var(--primary-color); color: var(--text-primary-color, #fff); }
  .btn.danger { background: var(--error-color, #db4437); border-color: var(--error-color, #db4437); color: #fff; }
  .btn:disabled { opacity: 0.45; cursor: default; }

  .editor { margin-top: 16px; border-top: 1px solid var(--divider-color); padding-top: 8px; }
  .editor .programs-head span { display: inline-flex; align-items: center; gap: 4px; }
  .ed-chips { margin-top: 8px; }
  .chip .dot, .ed-ch .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
  .ed-chart-wrap { margin-top: 8px; }
  .ed-chart { display: block; width: 100%; height: 230px; touch-action: none; user-select: none; -webkit-user-select: none; cursor: crosshair; }
  .ed-chart text { font-size: 11px; fill: var(--secondary-text-color); }
  .ed-chart .grid { stroke: var(--divider-color, rgba(127,127,127,0.25)); stroke-width: 1; }
  .ed-chart .guide { stroke: var(--primary-text-color); stroke-width: 1; stroke-dasharray: 2 3; opacity: 0.5; }
  .ed-chart .guide-label { fill: var(--primary-text-color); font-weight: 500; }
  .ed-chart .effect { stroke: #f5b301; stroke-width: 1; stroke-dasharray: 1 2; }
  .ed-chart .handle { cursor: grab; }
  .ed-chart .hit { fill: none; stroke: transparent; stroke-width: 16; pointer-events: stroke; cursor: pointer; }
  .ed-ch-name { cursor: pointer; }
  .ed-ch.active .ed-ch-name { color: var(--primary-text-color); font-weight: 600; }
  .ed-status { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
  .ed-status .hint { flex-basis: 100%; }
  .ed-detail { margin-top: 10px; padding: 10px; border-radius: 8px; background: var(--secondary-background-color); }
  .ed-point-head { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font-size: 0.9em; color: var(--primary-text-color); }
  .ed-time, .ed-effect select { font: inherit; font-size: 0.9em; padding: 4px 6px; border-radius: 6px; border: 1px solid var(--divider-color);
           background: var(--card-background-color, #fff); color: var(--primary-text-color); }
  .ed-time { margin-left: 8px; }
  .spacer { flex: 1; }
  .ed-ch { display: grid; grid-template-columns: minmax(0, 8.5em) 1fr 3.2em; align-items: center; gap: 8px; margin-top: 8px;
           font-size: 0.85em; color: var(--secondary-text-color); }
  .ed-ch input[type=range] { margin: 0; }
  .ed-val { text-align: right; color: var(--primary-text-color); font-variant-numeric: tabular-nums; }
  .ed-effect { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .buttons .spacer { flex: 1; }
`;

if (!customElements.get("kessil-card")) {
  customElements.define("kessil-card", KessilCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "kessil-card",
    name: "Kessil",
    description: "Mode, daily curve and channel sliders for a Kessil group",
    preview: false,
  });
  console.info(`%c KESSIL-CARD %c ${CARD_VERSION} `, "background:#f5761a;color:#fff", "background:#333;color:#fff");
}
