import { describe, test, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { SettingRow } from './primitives';

/**
 * A row's label names the control it holds and its description describes it.
 * A select's role and name sit on its trigger, so the trigger takes them.
 */

function descriptionOf(el: HTMLElement): string {
  const id = el.getAttribute('aria-describedby');
  return (id && document.getElementById(id)?.textContent) || '';
}

describe('SettingRow accessible name', () => {
  test('a switch is named and described by its row', () => {
    render(
      <SettingRow label="Notifications" description="Tell me when notes are ready">
        <Switch />
      </SettingRow>
    );
    const control = screen.getByRole('switch', { name: 'Notifications' });
    expect(descriptionOf(control)).toBe('Tell me when notes are ready');
  });

  test('a select trigger is named and described by its row', () => {
    render(
      <SettingRow label="Microphone" description="Which input device to record from">
        <Select value="default">
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="default">System Default</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
    );
    const control = screen.getByRole('combobox', { name: 'Microphone' });
    expect(descriptionOf(control)).toBe('Which input device to record from');
  });

  test('a select trigger keeps a name of its own', () => {
    render(
      <SettingRow label="Language">
        <Select value="en">
          <SelectTrigger aria-label="Summary language">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="en">English</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
    );
    expect(screen.getByRole('combobox', { name: 'Summary language' })).toBeTruthy();
  });

  test('a select followed by status lines is still named by its row', () => {
    const downloading = true as boolean;
    const failed = false as boolean;
    render(
      <SettingRow label="Model" description="Runs on this device">
        <Select value="parakeet">
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="parakeet">Parakeet</SelectItem>
          </SelectContent>
        </Select>
        {downloading && <p>Downloading</p>}
        {failed && <p role="alert">Failed</p>}
      </SettingRow>
    );
    const control = screen.getByRole('combobox', { name: 'Model' });
    expect(descriptionOf(control)).toBe('Runs on this device');
    // The status line next to the select is still rendered, unnamed.
    expect(screen.getByText('Downloading').getAttribute('aria-labelledby')).toBeNull();
  });

  test('an input is named and described by its row', () => {
    render(
      <SettingRow label="Server address" description="Where the model runs">
        <Input />
      </SettingRow>
    );
    const control = screen.getByRole('textbox', { name: 'Server address' });
    expect(descriptionOf(control)).toBe('Where the model runs');
  });

  test('a button keeps the name its text gives it', () => {
    render(
      <SettingRow label="Storage folder">
        <button type="button">Change</button>
      </SettingRow>
    );
    const control = screen.getByRole('button', { name: 'Change' });
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
  });

  test('a blank aria-label does not count as a name', () => {
    render(
      <SettingRow label="Notifications">
        <Switch aria-label="  " />
      </SettingRow>
    );
    const control = screen.getByRole('switch', { name: 'Notifications' });
    expect(control.hasAttribute('aria-label')).toBe(false);
  });

  test('a blank aria-describedby is replaced by the row description', () => {
    render(
      <SettingRow label="Notifications" description="Tell me when notes are ready">
        <Switch aria-describedby=" " />
      </SettingRow>
    );
    expect(descriptionOf(screen.getByRole('switch'))).toBe('Tell me when notes are ready');
  });

  test('an aria-labelledby of its own is kept', () => {
    render(
      <>
        <span id="own-name">Own name</span>
        <SettingRow label="Notifications">
          <Switch aria-labelledby="own-name" />
        </SettingRow>
      </>
    );
    const control = screen.getByRole('switch', { name: 'Own name' });
    expect(control.getAttribute('aria-labelledby')).toBe('own-name');
  });

  test('two controls in one row are left alone', () => {
    render(
      <SettingRow label="Auto-stop">
        <Switch />
        <Switch aria-label="Other" />
      </SettingRow>
    );
    expect(screen.queryByRole('switch', { name: 'Auto-stop' })).toBeNull();
  });
});
