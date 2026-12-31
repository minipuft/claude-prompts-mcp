import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const VALIDATOR = path.resolve(process.cwd(), 'scripts/validate-readme.js');

function validateFixture(body: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'validate-readme-'));
  const readme = path.join(directory, 'README.md');
  writeFileSync(readme, body);

  try {
    const result = spawnSync(process.execPath, [VALIDATOR, '--mode=warn', `--path=${readme}`], {
      encoding: 'utf8',
    });

    if (result.error) throw result.error;
    return result.stderr;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const BASE_README = `# Fixture

**Fixture tagline**

<!-- diataxis: how-to -->

## Quick Start

Run the fixture.
`;

describe('validate-readme reader-facing terminology', () => {
  test('keeps Diátaxis labels valid inside maintainer comments', () => {
    expect(validateFixture(BASE_README)).not.toContain('terminology:');
  });

  test('rejects Diátaxis terminology in reader-facing prose', () => {
    const output = validateFixture(`${BASE_README}\nThe docs use the Diátaxis framework.\n`);

    expect(output).toContain('terminology:');
    expect(output).toContain('describe the reader task instead');
  });
});

describe('validate-readme local media', () => {
  test('rejects an image whose local file is missing, naming it', () => {
    const errors = validateFixture(`${BASE_README}\n<img src="assets/gone.gif" alt="a demo" />\n`);

    expect(errors).toContain('internal link "assets/gone.gif"');
  });

  test('accepts a hosted video, which it cannot look up', () => {
    const errors = validateFixture(
      `${BASE_README}\n<video src="https://example.com/film.mp4" controls></video>\n`
    );

    expect(errors).not.toContain('internal link');
  });
});

describe('validate-readme docs page links', () => {
  test('rejects a dead relative link on a docs page, naming the page, and accepts a live one', () => {
    const docs = mkdtempSync(path.join(tmpdir(), 'validate-readme-docs-'));
    mkdirSync(path.join(docs, 'guides'));
    writeFileSync(path.join(docs, 'guides', 'live.md'), '# Live\n');
    writeFileSync(
      path.join(docs, 'guides', 'page.md'),
      '[here](./live.md#section) and [gone](./gone.md)\n'
    );

    try {
      const result = spawnSync(
        process.execPath,
        [VALIDATOR, '--mode=block', `--docs-dir=${docs}`],
        { encoding: 'utf8' }
      );

      if (result.error) throw result.error;
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('page.md:1: link: internal link "./gone.md"');
      expect(result.stderr).toContain('1 charter violation(s)');
    } finally {
      rmSync(docs, { recursive: true, force: true });
    }
  });
});

// The shape docs/reference/mcp-tools.md carried from 2026-02-02 to 2026-12-30: a fence opened with
// four backticks and "closed" with three, so the page rendered as code up to the next
// four-backtick line.
const SWALLOWING_FENCE = [
  '````bash',
  'first()',
  '```',
  '',
  'Prose the page meant to show as prose.',
  '',
  '```bash',
  'second()',
  '```',
  '',
  '- a note',
  '',
  '````',
  '',
].join('\n');
const FIXTURE_BODY_START = BASE_README.split('\n').length + 1;

describe('validate-readme code fences', () => {
  const fenceFindings = (body: string): string[] =>
    validateFixture(`${BASE_README}\n${body}`)
      .split('\n')
      .filter((line) => line.includes(': fence:'));

  test('rejects a fence closed with fewer marks than opened it, naming where it really closes', () => {
    const findings = fenceFindings(SWALLOWING_FENCE);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(`README.md:${FIXTURE_BODY_START}: fence:`);
    expect(findings[0]).toContain(`closes at line ${FIXTURE_BODY_START + 12}`);
    expect(findings[0]).toContain('holds 3 other fence line(s)');
  });

  test('accepts a longer fence that shows a whole shorter block', () => {
    expect(fenceFindings('````markdown\n```bash\nrun()\n```\n````\n')).toEqual([]);
  });

  test('accepts a tilde fence that shows backtick fence lines', () => {
    expect(fenceFindings('~~~markdown\n```bash\nrun()\n~~~\n')).toEqual([]);
  });

  test('rejects a fence that never closes', () => {
    const findings = fenceFindings('```bash\nrun()\n');

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('never closes');
  });

  test('reports a swallowing fence on a docs page under that page', () => {
    const docs = mkdtempSync(path.join(tmpdir(), 'validate-readme-docs-'));
    mkdirSync(path.join(docs, 'reference'));
    writeFileSync(path.join(docs, 'reference', 'page.md'), SWALLOWING_FENCE);

    try {
      const result = spawnSync(
        process.execPath,
        [VALIDATOR, '--mode=block', `--docs-dir=${docs}`],
        { encoding: 'utf8' }
      );

      if (result.error) throw result.error;
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('page.md:1: fence:');
      expect(result.stderr).toContain('1 charter violation(s)');
    } finally {
      rmSync(docs, { recursive: true, force: true });
    }
  });
});

describe('validate-readme prompt operands', () => {
  // Resolution runs against the repo's real shipped prompt set, so the ids below are ones that
  // shipped before the operand check existed; `ghost_*` ids ship nowhere.
  const operandFindings = (body: string): string[] =>
    validateFixture(`${BASE_README}\n${body}`)
      .split('\n')
      .filter((line) => line.includes('prompt-operand:'));

  test('accepts a prompt the package ships', () => {
    expect(operandFindings('Run `>>minimal_prompt`.\n')).toEqual([]);
  });

  test('rejects a prompt nothing ships, naming it', () => {
    const findings = operandFindings('Run `>>ghost_prompt`.\n');
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('ghost_prompt');
  });

  test('resolves a nested chain step by its parent/step id', () => {
    expect(operandFindings('Run `>>deep_analysis/initial_scan`.\n')).toEqual([]);
  });

  test('normalises hyphens the way the parser does', () => {
    expect(operandFindings('Run `>>minimal-prompt`.\n')).toEqual([]);
  });

  test('checks chain and delegation operands inside a fence', () => {
    const findings = operandFindings(
      '```\n>>minimal_prompt --> ghost_step ==> >>ghost_handoff\n```\n'
    );
    expect(findings).toHaveLength(2);
    expect(findings.join('\n')).toContain('ghost_step');
    expect(findings.join('\n')).toContain('ghost_handoff');
  });

  test('matches each inline span on its own, so adjacent table cells never join', () => {
    expect(operandFindings('| `>>` | `ghost_prompt` |\n')).toEqual([]);
  });

  test('accepts a placeholder declared in its own section', () => {
    const body = '## Compose\n\n<!-- illustrative-prompts: ghost_step -->\n\n`--> ghost_step`\n';
    expect(operandFindings(body)).toEqual([]);
  });

  test('a declaration stops at the next heading', () => {
    const body =
      '## One\n\n<!-- illustrative-prompts: ghost_step -->\n\n`>>ghost_step`\n\n## Two\n\n`>>ghost_step`\n';
    expect(operandFindings(body)).toHaveLength(1);
  });

  test('a heading-shaped line inside a fence does not end the section', () => {
    const body =
      '## One\n\n<!-- illustrative-prompts: ghost_step -->\n\n```bash\n# Try it\n>>ghost_step\n```\n';
    expect(operandFindings(body)).toEqual([]);
  });

  test('reads a prompt name inside a block that a longer fence shows', () => {
    const findings = operandFindings('````markdown\n```bash\n>>ghost_prompt\n```\n````\n');

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('ghost_prompt');
  });

  test('goes on reading code as code after a fence closed with fewer marks than opened it', () => {
    const findings = operandFindings(`${SWALLOWING_FENCE}\n\`\`\`bash\n>>ghost_prompt\n\`\`\`\n`);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('ghost_prompt');
  });

  test('reports a declaration its section no longer names', () => {
    const findings = operandFindings(
      '## One\n\n<!-- illustrative-prompts: ghost_step -->\n\nNo commands.\n'
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('no longer names it');
  });

  test('skips the words the parser lists as built-in commands', () => {
    const parserSource = readFileSync(
      path.resolve(process.cwd(), 'src/engine/execution/parsers/command-parser.ts'),
      'utf8'
    );
    const listed = [
      ...(parserSource.match(/const builtinCommands = \[([^\]]*)\]/)?.[1] ?? '').matchAll(
        /'([^']+)'/g
      ),
    ].map((m) => m[1]);
    expect(listed.length).toBeGreaterThan(0);
    expect(operandFindings(`${listed.map((word) => `\`>>${word}\``).join(' ')}\n`)).toEqual([]);
  });

  test('skips the words the routing patterns answer, including the optional-letter spellings', () => {
    const words = [
      'listprompt',
      'listprompts',
      'help',
      'status',
      'framework',
      'analytic',
      'guide',
      'gate',
    ];
    expect(operandFindings(`${words.map((word) => `\`>>${word}\``).join(' ')}\n`)).toEqual([]);
  });

  test('still rejects a word that is not built in', () => {
    expect(operandFindings('Run `>>helpful_ghost`.\n')).toHaveLength(1);
  });

  test('reports a built-in word declared illustrative', () => {
    const findings = operandFindings('## One\n\n<!-- illustrative-prompts: help -->\n\n`>>help`\n');
    expect(findings).toHaveLength(1);
  });

  test('reports a declared placeholder that actually ships', () => {
    const body = '## One\n\n<!-- illustrative-prompts: minimal_prompt -->\n\n`>>minimal_prompt`\n';
    const findings = operandFindings(body);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('but ships');
  });
});

describe('validate-readme operand pages', () => {
  test('the default run reads the README, every tutorial and the tools reference', () => {
    const result = spawnSync(process.execPath, [VALIDATOR, '--mode=block'], {
      encoding: 'utf8',
    });

    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    const pages = Number(result.stdout.match(/(\d+) page\(s\)/)?.[1]);
    // README.md + at least one tutorial + docs/reference/mcp-tools.md
    expect(pages).toBeGreaterThanOrEqual(3);
  });
});
