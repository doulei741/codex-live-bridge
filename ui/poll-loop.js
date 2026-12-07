// Every manual refresh owns a generation. Even a host ignoring AbortSignal cannot
// deliver an obsolete page or schedule a second loop after a selection change.
class PollLoop {
  constructor({ read, apply, onError, active, idleMs = 3000 }) {
    Object.assign(this, { read, apply, onError, active, idleMs });
    this.generation = 0;
    this.visible = true;
    this.enabled = false;
  }
  invalidate() {
    this.generation++;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = null;
  }
  stop() {
    this.enabled = false;
    this.invalidate();
  }
  start() {
    this.enabled = true;
    this.invalidate();
    if (this.visible) return this.poll(this.generation, 0);
  }
  setVisible(visible) {
    if (this.visible === visible) return;
    this.visible = visible;
    this.invalidate();
    if (visible && this.enabled) return this.poll(this.generation, 0);
  }
  async poll(generation, waitMs) {
    const controller = new AbortController();
    this.controller = controller;
    let delay = this.idleMs;
    let nextWait = 0;
    try {
      const page = await this.read(waitMs, controller.signal);
      if (generation !== this.generation) return;
      this.apply(page);
      if (page.hasMore || this.active()) {
        delay = 0;
        nextWait = page.hasMore ? 0 : 2000;
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.onError(error);
    }
    if (generation !== this.generation) return;
    this.controller = null;
    if (delay) this.timer = setTimeout(() => this.poll(generation, nextWait), delay);
    else void this.poll(generation, nextWait);
  }
}
module.exports = { PollLoop };
