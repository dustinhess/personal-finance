/**
 * Marks boxes that have more content out of view (`data-more-up/down/left/right`) so the CSS
 * can shade that edge. The attributes come off once the end is reached.
 */
const BOXES =
  '.pf-table-wrap, .pf-panel, .pf-modal-body, .pf-combobox-menu, .pf-stp-list, .pf-combine-list, pre';

function update(box: HTMLElement): void {
  const style = getComputedStyle(box);
  const scrollsY = /auto|scroll/.test(style.overflowY);
  const scrollsX = /auto|scroll/.test(style.overflowX);
  const more = {
    up: scrollsY && box.scrollTop > 1,
    down: scrollsY && box.scrollHeight - box.clientHeight - box.scrollTop > 1,
    left: scrollsX && box.scrollLeft > 1,
    right: scrollsX && box.scrollWidth - box.clientWidth - box.scrollLeft > 1,
  };
  for (const [edge, on] of Object.entries(more)) box.toggleAttribute(`data-more-${edge}`, on);
  box.toggleAttribute('data-scrollbox', (scrollsY && box.scrollHeight > box.clientHeight + 1) || more.left || more.right);
  // The shade has to cancel the box's own flex gap and bottom padding to sit flush.
  for (const [name, value] of [['--pf-box-gap', parseFloat(style.rowGap) || 0], ['--pf-box-pad', parseFloat(style.paddingBottom) || 0]] as const) {
    if (box.style.getPropertyValue(name) !== `${value}px`) box.style.setProperty(name, `${value}px`);
  }
}

export function watchScrollHints(root: HTMLElement): void {
  let queued = false;
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      root.querySelectorAll<HTMLElement>(BOXES).forEach(update);
    });
  };
  new MutationObserver(queue).observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['open', 'class', 'style', 'hidden'],
  });
  // Scroll events don't bubble, so listen on the way down.
  root.addEventListener('scroll', queue, true);
  window.addEventListener('resize', queue);
}
