import { desktopLocale, text } from '../locale.ts';

export interface GuestProcess {
  pid: number;
  start: string;
  name: string;
  ticks: number;
  rssKiB: number;
  terminable: boolean;
}
interface Sample {
  total: number;
  processes: GuestProcess[];
}
export interface GuestMonitor {
  sample(): Promise<Sample>;
  terminate(process: GuestProcess): Promise<void>;
}
export interface MonitorFrame extends HTMLIFrameElement {
  madobeProcessMonitor?: GuestMonitor;
}

export function mountProcessMonitor(section: HTMLDetailsElement, sources: () => { id: string; title: string; monitor: GuestMonitor }[]) {
  const select = section.querySelector('select')!;
  const refresh = section.querySelector<HTMLButtonElement>('[data-refresh-processes]')!;
  const rows = section.querySelector('tbody')!;
  const status = section.querySelector<HTMLOutputElement>('output')!;
  let active: GuestMonitor | undefined;
  let sample: Sample | undefined, previous: Sample | undefined;
  let selected: GuestProcess | undefined;
  let busy = false;
  let shown: [Sample | undefined, Sample | undefined, GuestProcess | undefined, boolean, string] | undefined;
  const rowNodes = new Map<string, HTMLTableRowElement>();
  const key = (process: GuestProcess) => `${process.pid}:${process.start}`;
  function render() {
    const next = [sample, previous, selected, busy, desktopLocale()] as const;
    if (shown && next.every((value, i) => value === shown?.[i])) return;
    shown = [...next];
    const delta = sample && previous ? sample.total - previous.total : 0;
    const past = new Map(previous?.processes.map(p => [key(p), p.ticks]));
    const live = new Set<string>();
    for (const process of sample?.processes ?? []) {
      const id = key(process);
      live.add(id);
      let row = rowNodes.get(id);
      if (!row) {
        row = rows.insertRow();
        rowNodes.set(id, row);
        for (let i = 0; i < 5; i++) row.insertCell();
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.terminate = id;
        row.cells[4].append(button);
      }
      const { cells } = row;
      const prior = past.get(id);
      cells[0].textContent = String(process.pid);
      cells[1].textContent = process.name;
      cells[2].textContent = delta > 0 && prior !== undefined ? (100 * (process.ticks - prior) / delta).toFixed(1) + '%' : '—';
      cells[3].textContent = (process.rssKiB / 1024).toFixed(1) + ' MiB';
      const button = cells[4].firstElementChild as HTMLButtonElement;
      button.hidden = !process.terminable;
      button.disabled = busy;
      button.textContent = selected && key(selected) === id
        ? text('終了を確認', 'Confirm termination') : text('終了', 'Terminate');
      button.setAttribute('aria-label', button.textContent + ' · ' + process.name + ' (PID ' + process.pid + ')');
    }
    for (const [id, row] of rowNodes) if (!live.has(id)) {
      row.remove();
      rowNodes.delete(id);
    }
    if (selected && !live.has(key(selected))) selected = undefined;
  }

  function sync() {
    const current = sources();
    const wanted = current.find(source => source.id === select.value) ?? current[0];
    const options = JSON.stringify(current.map(({ id, title }) => [id, title]));
    if (select.dataset.options !== options) {
      select.replaceChildren(...current.map(source => new Option(source.title, source.id)));
      if (wanted) select.value = wanted.id;
      select.dataset.options = options;
    }
    if (active !== wanted?.monitor) {
      active = wanted?.monitor;
      sample = previous = selected = undefined;
      status.textContent = '';
    }
    const ready = Boolean(active);
    select.disabled = current.length < 2 || busy;
    refresh.disabled = !ready || busy;
    if (!ready) status.textContent = text('Linux を起動するとプロセスを表示できます。', 'Start Linux to view its processes.');
    render();
    return active;
  }

  async function update() {
    if (!section.open || !section.getClientRects().length || document.hidden || busy) return;
    const monitor = sync();
    if (!monitor) return;
    busy = true;
    refresh.disabled = true;
    try {
      const next = await monitor.sample();
      if (!sources().some(source => source.monitor === monitor)) return;
      previous = sample;
      sample = next;
    } catch (error) {
      status.textContent = text('取得できませんでした。', 'Could not refresh processes.') + ' ' + String(error);
    } finally {
      busy = false;
      sync();
    }
  }

  rows.addEventListener('click', async event => {
    const id = (event.target as HTMLElement).closest('button')?.dataset.terminate;
    const process = sample?.processes.find(p => key(p) === id && p.terminable);
    if (!process || busy || !active) return;
    if (!selected || key(selected) !== id) {
      selected = process;
      status.textContent = text(`${process.name} (PID ${process.pid}) を終了しますか？`, `Terminate ${process.name} (PID ${process.pid})?`);
      render();
      return;
    }
    const monitor = active;
    selected = undefined;
    busy = true;
    render();
    try {
      await monitor.terminate(process);
      status.textContent = text(`PID ${process.pid} に終了シグナルを送りました。`, `Sent a termination signal to PID ${process.pid}.`);
    } catch (error) {
      status.textContent = text('終了できませんでした。', 'Could not terminate the process.') + ' ' + String(error);
    } finally {
      busy = false;
      void update();
    }
  });
  rows.addEventListener('keydown', event => {
    if (event.key === 'Escape' && selected) {
      selected = undefined;
      status.textContent = '';
      render();
    }
  });
  select.onchange = () => void update();
  refresh.onclick = () => void update();
  section.addEventListener('toggle', () => { if (section.open) void update(); });
  setInterval(() => void update(), 2000);
  return () => { if (section.open && !busy) sync(); };
}
