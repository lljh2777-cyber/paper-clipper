// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Template } from '../types/types';
import { templates } from './template-manager';
import { initializeTemplateValidation, showTemplateEditor, updateTemplateFromForm } from './template-ui';
import { isSettingsSection } from './settings-section-ui';

vi.mock('../utils/template-editor', () => import('../utils/paper-template-editor'));

const html = readFileSync('src/settings.html', 'utf8');
const paper: Template = {
	id: 'paper', name: 'Paper', behavior: 'append-specific', vault: 'Imported vault',
	noteNameFormat: '{{title}}', noteContentFormat: 'A body B', path: 'Archive/{{published}}',
	properties: [{ id: 'n', type: 'number', name: 'articles', value: '42' }],
	triggers: ['https://journals.plos.org/', 'schema:@Article'], context: 'Custom'
};

beforeEach(() => {
	document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
	templates.push(structuredClone(paper));
	initializeTemplateValidation();
});

afterEach(() => {
	templates.length = 0;
	document.body.replaceChildren();
});

it('inserts one variable in the selection and preserves collapsed template settings', () => {
	showTemplateEditor(templates[0]);
	showTemplateEditor(templates[0]);
	expect(document.querySelectorAll('.template-insert')).toHaveLength(2);
	expect(document.querySelector('.paper-template-options[open]')).toBeNull();
	const field = document.querySelector<HTMLTextAreaElement>('#note-content-format')!;
	const form = document.getElementById('template-settings-form')!;
	const edit = vi.fn(updateTemplateFromForm);
	form.addEventListener('input', edit);
	field.setSelectionRange(2, 6);
	form.querySelector<HTMLButtonElement>('button[title="{{content}}"]')!.click();
	expect(edit).toHaveBeenCalledTimes(1);
	expect(templates[0]).toEqual({ ...paper, noteContentFormat: 'A {{content}} B' });
	expect(document.activeElement).toBe(field);
	field.blur();
});

it('reveals invalid advanced fields and resets the panels when switching templates', () => {
	showTemplateEditor({ ...paper, properties: [{ name: 'bad', value: '{{}}' }] });
	expect(document.querySelector('details[open] #template-properties .validation-error')).toBeTruthy();
	showTemplateEditor(templates[0]);
	expect(document.querySelector('.paper-template-options[open]')).toBeNull();
	expect(document.querySelector('.validation-error')).toBeNull();
	expect(isSettingsSection('reader')).toBe(false);
	expect(isSettingsSection('highlighter')).toBe(false);
	expect(isSettingsSection('general')).toBe(true);
});
