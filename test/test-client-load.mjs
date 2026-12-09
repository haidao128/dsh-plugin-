import fs from "node:fs";

const file = new URL("../lib/client.js", import.meta.url);
const code = fs.readFileSync(file, "utf8");

let factory = null;
const fakeWindow = { __ModuleLoader__: { load(def) { factory = def.factory; } } };
new Function("window", code)(fakeWindow);
if (typeof factory !== "function") throw new Error("factory not captured");

const react = {
  useState: (value) => [typeof value === "function" ? value() : value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value === undefined ? null : value }),
  useCallback: (fn) => fn,
};
const requireFn = (name) => {
  if (name === "react") return react;
  throw new Error("unexpected require: " + name);
};

const mod = factory(requireFn);
if (!mod || typeof mod.apply !== "function") throw new Error("apply missing");
if (!Array.isArray(mod.inject) || mod.inject.indexOf("slots") === -1) throw new Error("inject wrong");

let registered = null;
mod.apply({
  slots: {
    inject(name, fn) { if (name !== "shell.overlay") throw new Error("bad slot " + name); fn(); },
    register(def, comp) { registered = { def, comp }; return {}; },
  },
});
if (!registered) throw new Error("nothing registered");
const def = registered.def;
if (def.name !== "shell.overlay" || def.id !== "housekeeper-restart" || def.order !== 20) {
  throw new Error("slot def wrong: " + JSON.stringify(def));
}
console.log("PASS client load: inject=" + JSON.stringify(mod.inject) + " slot=" + def.name + " id=" + def.id + " order=" + def.order);
