import { getMessage } from './i18n';

type Field = HTMLInputElement | HTMLTextAreaElement;
const commonFields = [
	['paperFieldTitle', '{{title}}'],
	['paperFieldAuthor', '{{author}}'],
	['paperFieldPublished', '{{published}}'],
] as const;

// Native controls stay the source of truth for validation, imports and autosave.
export function createTemplateEditor(field: Field): void {
	const body = field.id === 'note-content-format';
	if (!body && field.id !== 'note-name-format') return;
	const toolbar = document.createElement('div');
	toolbar.className = 'template-insert';
	toolbar.setAttribute('role', 'group');
	toolbar.setAttribute('aria-label', getMessage('paperInsert'));
	toolbar.textContent = getMessage('paperInsert');
	const variables = body
		? [['paperFieldBody', '{{content}}'], ...commonFields, ['paperFieldSource', '{{url}}']]
		: commonFields;
	for (const [label, variable] of variables) {
		const button = document.createElement('button');
		button.type = 'button';
		button.textContent = getMessage(label);
		button.title = variable;
		button.addEventListener('click', () => {
			field.focus();
			field.setRangeText(variable, field.selectionStart ?? field.value.length, field.selectionEnd ?? field.value.length, 'end');
			field.dispatchEvent(new Event('input', { bubbles: true }));
		});
		toolbar.append(button);
	}
	field.before(toolbar);
}

export function destroyTemplateEditors(root: HTMLElement): void {
	root.querySelectorAll('.template-insert').forEach(toolbar => toolbar.remove());
}

export function setTemplateEditorValue(field: Field, value: string): void {
	field.value = value;
}
