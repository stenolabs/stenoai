import { describe, expect, it } from 'vitest';
import { parseEnvLines, splitCommandLine } from './commandLine';

describe('splitCommandLine', () => {
  it('splits words like a shell, without expanding anything', () => {
    expect(splitCommandLine('npx -y @modelcontextprotocol/server-filesystem ~/Notes')).toEqual([
      'npx',
      '-y',
      '@modelcontextprotocol/server-filesystem',
      '~/Notes',
    ]);
    expect(splitCommandLine(`uvx "my server" 'a b' c\\ d $HOME`)).toEqual([
      'uvx',
      'my server',
      'a b',
      'c d',
      '$HOME',
    ]);
    expect(splitCommandLine('cmd "say \\"hi\\""')).toEqual(['cmd', 'say "hi"']);
    expect(splitCommandLine('cmd ""')).toEqual(['cmd', '']);
    expect(splitCommandLine('  ')).toEqual([]);
  });

  it('refuses an unterminated quote', () => {
    expect(splitCommandLine('npx "oops')).toBeNull();
  });

  it('keeps Windows paths as typed', () => {
    const win = { windows: true };
    expect(splitCommandLine('C:\\Tools\\node.exe C:\\mcp\\server.js', win)).toEqual([
      'C:\\Tools\\node.exe',
      'C:\\mcp\\server.js',
    ]);
    expect(splitCommandLine('node "C:\\Program Files\\mcp\\server.js" \\\\host\\share', win)).toEqual([
      'node',
      'C:\\Program Files\\mcp\\server.js',
      '\\\\host\\share',
    ]);
    // A trailing backslash before the closing quote, and an escaped quote,
    // follow the Windows rules: 2n backslashes + quote = n backslashes.
    expect(splitCommandLine('cmd "C:\\dir\\\\" "say \\"hi\\""', win)).toEqual([
      'cmd',
      'C:\\dir\\',
      'say "hi"',
    ]);
    // A single quote is an ordinary character on Windows, not a quote.
    expect(splitCommandLine("C:\\Users\\O'Brien\\server.exe --stdio", win)).toEqual([
      "C:\\Users\\O'Brien\\server.exe",
      '--stdio',
    ]);
    expect(splitCommandLine("echo 'a b'", win)).toEqual(['echo', "'a", "b'"]);
    // Two double quotes inside quotes are one literal quote, as in the MSVC runtime.
    expect(splitCommandLine('cmd "{""key"": 1}"', win)).toEqual(['cmd', '{"key": 1}']);
    expect(splitCommandLine('cmd "a""b"', win)).toEqual(['cmd', 'a"b']);
    // Elsewhere they close and open a quote again.
    expect(splitCommandLine('cmd "a""b"')).toEqual(['cmd', 'ab']);
  });
});

describe('parseEnvLines', () => {
  it('reads KEY=value lines, skipping blanks and comments', () => {
    expect(parseEnvLines('API_KEY=abc=def\n\n# note\nexport TEAM="Core team"\n')).toEqual({
      env: { API_KEY: 'abc=def', TEAM: 'Core team' },
    });
  });

  it('points at the first bad line', () => {
    expect(parseEnvLines('A=1\nnot a pair\n')).toEqual({ error: 2 });
    expect(parseEnvLines('1BAD=x')).toEqual({ error: 1 });
  });
});
