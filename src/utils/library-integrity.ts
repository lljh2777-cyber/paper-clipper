import { getMessage } from './i18n';
import { inspectArchive, type ArchiveDirectory } from './archive-inspection';
import { renderIntegrity } from './integrity-panel';

// The library scan still reads only translation.json. Each expansion checks
// exactly one archive, without network access or a write permission prompt.
export function libraryIntegrity(root: FileSystemDirectoryHandle, folder: string) {
	const details = document.createElement('details');
	details.className = 'integrity-panel';
	const summary = document.createElement('summary');
	summary.textContent = getMessage('integrityHeading');
	const panel = document.createElement('div');
	const status = document.createElement('p');
	status.setAttribute('role', 'status');
	const refresh = document.createElement('button');
	refresh.type = 'button';
	refresh.textContent = getMessage('integrityRefresh');
	const repair = document.createElement('button');
	repair.type = 'button';
	repair.hidden = true;
	details.append(summary, status, panel, refresh, repair);
	let directory: ArchiveDirectory | undefined;
	let busy = false;
	async function run(write: boolean) {
		if (busy) return;
		busy = true;
		repair.disabled = refresh.disabled = true;
		status.textContent = getMessage(write ? 'integrityDownloading' : 'integrityChecking');
		try {
			if (write && (!directory || await directory.requestPermission({ mode: 'readwrite' }) !== 'granted')) {
				status.textContent = getMessage('integrityPermission');
				return;
			}
			if (!write) directory = await root.getDirectoryHandle(folder) as ArchiveDirectory;
			const report = await inspectArchive(directory!, write);
			renderIntegrity(panel, report);
			status.textContent = getMessage('integrityStatus_' + report.status);
			repair.hidden = report.repairable.length === 0;
			repair.textContent = getMessage('integrityRepair', String(report.repairable.length));
		} catch {
			panel.replaceChildren();
			repair.hidden = true;
			status.textContent = getMessage('integrityReadError');
		} finally { busy = false; refresh.disabled = repair.disabled = false; }
	}
	details.ontoggle = () => { if (details.open) void run(false); };
	refresh.onclick = () => void run(false);
	repair.onclick = () => void run(true);
	return details;
}
