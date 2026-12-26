import { integrityRows, type ContentChecks, type IntegrityReport } from './paper-integrity.mjs';
import { getMessage } from './i18n';

export function renderMetrics(container: HTMLElement, report: { metrics: ContentChecks } | IntegrityReport) {
	const table = document.createElement('dl');
	table.className = 'integrity-metrics';
	for (const row of integrityRows(report, /^zh/i.test(document.documentElement.lang))) {
		const pair = document.createElement('div');
		pair.dataset.state = row.state;
		const name = document.createElement('dt');
		const value = document.createElement('dd');
		name.textContent = row.label;
		value.textContent = (row.state === 'attention' ? '⚠ ' : '') + row.value;
		pair.append(name, value);
		table.append(pair);
	}
	container.replaceChildren(table);
}

export function renderIntegrity(container: HTMLElement, report: IntegrityReport) {
	renderMetrics(container, report);
	const note = (text: string, warning = false) => {
		const p = document.createElement('p');
		p.textContent = text;
		p.dataset.state = warning ? 'attention' : 'info';
		container.append(p);
	};
	if (report.changed) note(getMessage('integrityEdited'), true);
	if (report.restored.length) note(getMessage('integrityRestored', report.restored.join(', ')));
	if (report.conflicts.length) note(getMessage('integrityConflict', report.conflicts.join(', ')), true);
	if (report.missing.length) note(getMessage('integrityMissing', report.missing.join(', ')), true);
	if (report.failed?.length) note(getMessage('integrityFailed', report.failed.join(', ')), true);
	const unavailable = report.missing.filter(f => !report.repairable.includes(f));
	if (unavailable.length) note(getMessage('integrityUnavailable', unavailable.join(', ')));
	if (report.files.length) {
		const details = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = getMessage('integrityDetails', String(report.files.length));
		const list = document.createElement('dl');
		list.className = 'integrity-metrics';
		for (const file of report.files) {
			const row = document.createElement('div');
			row.dataset.state = file.state === 'ok' ? 'pass' : 'attention';
			const label = document.createElement('dt');
			label.textContent = file.path.split('/').pop()!;
			const measurement = document.createElement('dd');
			measurement.textContent = file.state === 'ok' ?
				(file.width ? file.width + ' × ' + file.height + ' · ' : '') + (file.size! / 1000000).toFixed(2) + ' MB' :
				getMessage('integrityFile_' + file.state);
			row.append(label, measurement);
			list.append(row);
		}
		details.append(summary, list);
		container.append(details);
	}
	note(getMessage('integrityScope'));
}
