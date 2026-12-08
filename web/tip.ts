// Tooltip próprio para qualquer elemento com data-tip: aparece na hora (o title do navegador demora) e fica
// num elemento fixo no body, então nunca é cortado por tabelas com rolagem nem sai da janela: vai acima do
// alvo, abaixo quando não cabe, e encosta na borda quando o alvo está no canto.

const GAP = 6;
const EDGE = 8;
let box: HTMLDivElement | null = null;
let current: Element | null = null;

function place(el: Element): void {
  const text = el.getAttribute("data-tip");
  if (!text) return hide();
  if (!box) {
    box = document.createElement("div");
    box.className = "tip-box";
    box.setAttribute("role", "tooltip");
    document.body.appendChild(box);
  }
  current = el;
  box.textContent = text;
  box.style.left = "0px";
  box.style.top = "0px";
  box.classList.add("on");
  const r = el.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const left = Math.max(EDGE, Math.min(r.left + r.width / 2 - b.width / 2, vw - b.width - EDGE));
  let top = r.top - b.height - GAP;
  if (top < EDGE) top = r.bottom + GAP;
  if (top + b.height > vh - EDGE) top = Math.max(EDGE, vh - b.height - EDGE);
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
}

function hide(): void {
  current = null;
  box?.classList.remove("on");
}

const target = (e: Event): Element | null => ((e.target as Element | null)?.closest?.("[data-tip]") as Element | null) ?? null;

document.addEventListener("mouseover", (e) => {
  const el = target(e);
  if (el === current) return;
  if (el) place(el);
  else hide();
});
document.addEventListener("mouseout", (e) => {
  if (current && !(e.relatedTarget instanceof Node && current.contains(e.relatedTarget))) hide();
});
document.addEventListener("focusin", (e) => {
  const el = target(e);
  if (el && (e.target as Element).matches(":focus-visible")) place(el);
});
document.addEventListener("focusout", hide);
// Clicar costuma trocar o texto ou tirar o botão da tela: some e volta no próximo passar do mouse.
document.addEventListener("pointerdown", hide);
document.addEventListener("keydown", (e) => e.key === "Escape" && hide());
window.addEventListener("scroll", hide, true);
window.addEventListener("resize", hide);
