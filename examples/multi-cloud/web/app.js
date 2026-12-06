// `freeweave up` publishes the frontend's env (from stack.yaml) as /__freeweave/env.json,
// so a static build can find the API without a rebuild.
const env = await fetch("/__freeweave/env.json").then((r) => r.json());
const api = env.API_URL;
document.getElementById("api").textContent = api;

const show = (n) => (document.getElementById("count").textContent = n);

const load = async () => show((await fetch(api).then((r) => r.json())).visits);

document.getElementById("visit").addEventListener("click", async () => {
  show((await fetch(`${api}/visit`, { method: "POST" }).then((r) => r.json())).visits);
});

load().catch((e) => show("API unreachable: " + e.message));
