import { text } from './desktop-locale.ts';

// Launch choices live in the desktop URL, so the same link reproduces the guest.
export function mountLinuxSettings(form: HTMLFormElement, saveVolume: (name: string) => void) {
  const params = new URLSearchParams(location.search);
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const select = (name: string) => form.elements.namedItem(name) as HTMLSelectElement;
  const profile = select('engine'), network = select('network'), display = select('screen'), memory = select('ram'), keymap = select('keymap');
  const cpus = select('cpus');
  const relay = field('servers'), disk = field('volume'), sound = field('audio'), share = field('files');
  const feedback = form.querySelector('output')!;
  const cpu = params.get('cpu') ?? (params.get('cpujit') === '1' ? 'hybrid' : 'kwemu');
  const runtime = params.get('runtime');
  profile.value = cpu === 'kwemu' ? (runtime === 'odin' ? 'host' : runtime ?? 'auto') : cpu;
  memory.value = params.get('memory') ?? '96';
  const requestedCpus = params.get('cpus');
  let preferredCpus = requestedCpus === '1' || requestedCpus === '2' ? requestedCpus : '4';
  network.value = params.get('net') ?? 'none';
  relay.value = params.getAll('relay').join(' ');
  disk.value = params.get('disk') ?? '';
  display.value = params.get('display') === 'fb' ? 'fb' : 'wayland';
  sound.checked = params.get('sound') === '1';
  share.checked = params.get('share') === '1';
  keymap.value = ['us', 'dvorak'].includes(params.get('keymap') ?? '') ? params.get('keymap')! : 'browser';

  const tools = form.querySelector<HTMLFieldSetElement>('#volume-tools')!;
  tools.addEventListener('click', async event => {
    const action = (event.target as Element).closest('button')?.dataset.volume;
    if (!action || tools.disabled) return;
    const name = disk.value;
    if (!name || !disk.checkValidity()) {
      feedback.textContent = text('操作する永続ディスク名を入力してください。', 'Enter the persistent disk name.');
      disk.focus();
      return;
    }
    const file = field('archive').files?.[0];
    if (action === 'import' && !file) {
      feedback.textContent = text('復元するバックアップを選んでください。', 'Choose a backup to restore.');
      return;
    }
    if (action !== 'export' && !confirm(text(
      `ディスク「${name}」の内容を${action === 'import' ? 'バックアップで置き換え' : '初期化し'}ますか？`,
      action === 'import' ? `Replace the contents of "${name}" with this backup?` : `Reset the disk "${name}"?`,
    ))) return;
    tools.disabled = true;
    feedback.textContent = text('ディスクを処理しています…', 'Working on the disk…');
    try {
      const { manageVolume } = await import(new URL('linux/guest-disk.js', document.baseURI).href);
      const archive = await manageVolume(name, action, file);
      if (action === 'export') {
        const link = document.createElement('a');
        const href = URL.createObjectURL(archive);
        link.href = href;
        link.download = name + '.kwsparse.gz';
        link.click();
        setTimeout(() => URL.revokeObjectURL(href), 60000);
      }
      feedback.textContent = text(
        `「${name}」を${action === 'export' ? '書き出し' : action === 'import' ? '復元し' : '初期化し'}ました。`,
        `${action === 'export' ? 'Exported' : action === 'import' ? 'Restored' : 'Reset'} "${name}".`,
      );
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      tools.disabled = false;
    }
  });

  function networkFields() {
    const framebuffer = display.value === 'fb';
    network.disabled = framebuffer;
    share.disabled = framebuffer;
    relay.disabled = framebuffer || network.value !== 'wisp';
    relay.required = !relay.disabled;
    relay.setCustomValidity('');
  }
  function cpuFields() {
    const autoOdin = profile.value === 'auto' && (
      params.get('buffers') === 'kwshm' || display.value === 'fb' || network.value !== 'none' || sound.checked || share.checked
    );
    cpus.disabled = params.get('handoff') === '1' || autoOdin || !['auto', 'unkernel'].includes(profile.value);
    cpus.value = cpus.disabled ? '1' : preferredCpus;
  }
  networkFields();
  cpuFields();
  for (const input of [profile, display, network, sound, share]) input.addEventListener('change', cpuFields);
  cpus.addEventListener('change', () => { preferredCpus = cpus.value; });
  display.addEventListener('change', networkFields);
  network.addEventListener('change', networkFields);
  relay.addEventListener('input', () => relay.setCustomValidity(''));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const url = new URL(location.href);
    const next = url.searchParams;
    const set = (name: string, value: string) => value ? next.set(name, value) : next.delete(name);
    const servers = relay.value.trim().split(/\s+/).filter(Boolean);
    if (!relay.disabled && (!servers.length || servers.some(s => {
      try { return !['wss:', 'ws:'].includes(new URL(s).protocol); } catch { return true; }
    }))) {
      relay.setCustomValidity(text('ws:// または wss:// から始まる中継 URL を入力してください', 'Enter relay URLs beginning with ws:// or wss://.'));
      relay.reportValidity();
      return;
    }
    const cpu = profile.value === 'odin' || profile.value === 'hybrid' ? profile.value : '';
    set('runtime', profile.value === 'unkernel' ? 'unkernel' : profile.value === 'auto' ? '' : 'odin');
    set('cpu', cpu);
    set('cpus', cpus.disabled ? '' : cpus.value);
    if (cpu !== 'hybrid' && cpu !== 'odin') next.delete('cpujit');
    if (cpu === 'odin') next.delete('handoff');
    set('net', network.disabled || network.value === 'none' ? '' : network.value);
    next.delete('relay');
    if (!relay.disabled) servers.forEach(s => next.append('relay', s));
    set('disk', disk.value);
    set('memory', memory.value === '96' ? '' : memory.value);
    set('display', display.value === 'fb' ? 'fb' : '');
    set('sound', sound.checked ? '1' : '');
    set('share', !share.disabled && share.checked ? '1' : '');
    set('keymap', keymap.value === 'browser' ? '' : keymap.value);
    history.replaceState(history.state, '', url);
    saveVolume(disk.value);
    feedback.textContent = text('保存しました。Linux の次回起動または再起動で適用します。', 'Saved. The settings apply the next time Linux starts.');
  });
}
