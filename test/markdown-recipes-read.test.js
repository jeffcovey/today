import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { getSqlColumns } from '../src/plugin-schemas.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readScript = path.join(repoRoot, 'plugins/markdown-recipes/read.js');
const recipesBin = path.join(repoRoot, 'bin/recipes');

describe('markdown-recipes read', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-recipes-'));
    fs.mkdirSync(path.join(root, 'vault/recipes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'vault/recipes/keep.md'), '# Keep\n');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function runReader(fileFilter, nodeArgs = []) {
    const result = spawnSync(process.execPath, [...nodeArgs, readScript], {
      cwd: root,
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        PLUGIN_CONFIG: JSON.stringify({ recipes_directory: 'vault/recipes' }),
        FILE_FILTER: fileFilter
      },
      encoding: 'utf8'
    });
    return { status: result.status, output: JSON.parse(result.stdout) };
  }

  test('a deleted recipe path triggers a full read', () => {
    const result = runReader('vault/recipes/deleted.md');

    expect(result.status).toBe(0);
    expect(result.output.entries.map(entry => entry.id)).toEqual(['vault/recipes/keep.md']);
    expect(result.output.files_processed).toBeUndefined();
    expect(result.output.incremental).toBeUndefined();
  });

  test('a missing markdown path outside the recipe directory stays incremental', () => {
    const result = runReader('vault/other/deleted.md');

    expect(result.status).toBe(0);
    expect(result.output.entries).toEqual([]);
    expect(result.output.files_processed).toEqual([]);
    expect(result.output.incremental).toBe(true);
  });

  test('a missing recipe directory is an error, not an empty library', () => {
    fs.rmSync(path.join(root, 'vault/recipes'), { recursive: true });
    const result = runReader('');

    expect(result.status).toBe(0);
    expect(result.output.error).toMatch(/Recipe directory not found: vault\/recipes/);
    expect(result.output.entries).toEqual([]);
  });

  test('an unreadable recipe file is an error, so the full read does not drop its row', () => {
    fs.writeFileSync(path.join(root, 'vault/recipes/locked.md'), '# Locked\n');
    // Make that one read fail the way a permission error or cloud placeholder does.
    const failRead = `import fs from 'fs';
      const read = fs.readFileSync;
      fs.readFileSync = function (file, ...rest) {
        if (String(file).endsWith('locked.md')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return read.call(this, file, ...rest);
      };`;
    const result = runReader('', ['--import', `data:text/javascript,${encodeURIComponent(failRead)}`]);

    expect(result.status).toBe(0);
    expect(result.output.error).toBe('Could not read 1 recipe file(s): vault/recipes/locked.md (EACCES)');
    expect(result.output.entries).toEqual([]);
  });

  test('show finds a recipe using the file path it prints', () => {
    const configPath = path.join(root, 'config.toml');
    fs.writeFileSync(configPath, 'timezone = "UTC"\n');

    const filePath = 'vault/recipes/keep.md';
    fs.mkdirSync(path.join(root, '.data'), { recursive: true });
    const db = new Database(path.join(root, '.data/today.db'));
    db.exec(`CREATE TABLE recipes (${getSqlColumns('recipes')})`);
    db.prepare(`INSERT INTO recipes (
      id, source, title, description, categories, cuisines, ingredients, instructions, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'markdown-recipes/default:vault/recipes/keep.md',
      'markdown-recipes/default',
      'Keep',
      null,
      '[]',
      '[]',
      JSON.stringify(['Water']),
      '[]',
      JSON.stringify({ file_path: filePath })
    );
    db.close();

    const result = spawnSync(process.execPath, [recipesBin, 'show', filePath], {
      cwd: root,
      env: { ...process.env, TODAY_CONFIG: configPath },
      encoding: 'utf8'
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Keep');
    expect(result.stdout).toContain(`File: ${filePath}`);
    expect(result.stdout).toContain('Water');
  });

  function runRecipes(recipes, ...args) {
    const configPath = path.join(root, 'config.toml');
    fs.writeFileSync(configPath, 'timezone = "UTC"\n');
    fs.mkdirSync(path.join(root, '.data'), { recursive: true });
    const db = new Database(path.join(root, '.data/today.db'));
    db.exec(`CREATE TABLE recipes (${getSqlColumns('recipes')})`);
    const insert = db.prepare(`INSERT INTO recipes (
      id, source, title, categories, cuisines, keywords, ingredients, instructions, nutrition, calories, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of recipes) {
      insert.run(`markdown-recipes/default:${r.title}`, 'markdown-recipes/default', r.title, '[]', '[]', '[]',
        JSON.stringify(r.ingredients || []), '[]', r.nutrition ? JSON.stringify(r.nutrition) : null,
        r.calories ?? null, '{}');
    }
    db.close();
    return spawnSync(process.execPath, [recipesBin, ...args], {
      cwd: root,
      env: { ...process.env, TODAY_CONFIG: configPath },
      encoding: 'utf8'
    });
  }

  const LIBRARY = [
    { title: 'Bean Stew', ingredients: ['1 can beans', '2 cups stock'] },
    { title: '100% Rye', ingredients: ['rye flour'] }
  ];

  test.each([
    ['_', []],
    ['%', ['100% Rye']],
    ['"', []],
    [',', []],
    ['cups stock', ['Bean Stew']]
  ])('search %s matches literally, not the JSON text', (term, titles) => {
    const result = runRecipes(LIBRARY, 'search', term);
    expect(result.status).toBe(0);
    const found = LIBRARY.map(r => r.title).filter(title => result.stdout.includes(title));
    expect(found).toEqual(titles);
  });

  test('show does not treat _ in a title as a wildcard', () => {
    const result = runRecipes(LIBRARY, 'show', 'n_S');
    expect(result.stdout).toContain('No recipe matches "n_S"');
  });

  test('stats counts a recipe with nutrition but no calories as having nutrition', () => {
    const result = runRecipes([
      { title: 'Protein Only', nutrition: { proteinContent: '8 g' } },
      { title: 'Plain' }
    ], 'stats');
    expect(result.stdout).toContain('Recipe library: 2 recipes, 1 with nutrition');
  });

  test('stats does not count a nutrition block without nutrient values', () => {
    const result = runRecipes([
      { title: 'Serving Only', nutrition: { '@type': 'NutritionInformation', servingSize: '1 bowl' } },
      { title: 'With Calories', nutrition: { '@type': 'NutritionInformation', calories: '200 kcal' } },
      { title: 'Plain' }
    ], 'stats');
    expect(result.stdout).toContain('Recipe library: 3 recipes, 1 with nutrition');
  });

  test('stats does not count empty nutrient values or a nutrition list', () => {
    const result = runRecipes([
      { title: 'Empty Strings', nutrition: { calories: '', proteinContent: '  ' } },
      { title: 'Nulls', nutrition: { calories: null, proteinContent: null } },
      { title: 'List', nutrition: ['200 kcal', '8 g protein'] },
      { title: 'Zero Fat', nutrition: { fatContent: 0 } },
      { title: 'Plain' }
    ], 'stats');
    expect(result.stdout).toContain('Recipe library: 5 recipes, 1 with nutrition');
  });

  test('stats does not count an empty container or a boolean as a nutrient value', () => {
    const result = runRecipes([
      { title: 'Empty Object', nutrition: { calories: {} } },
      { title: 'Empty List', nutrition: { calories: [] } },
      { title: 'False', nutrition: { calories: false } },
      { title: 'With Calories', nutrition: { calories: '200 kcal' } }
    ], 'stats');
    expect(result.stdout).toContain('Recipe library: 4 recipes, 1 with nutrition');
  });

  test.each([
    ['empty values', { calories: '', proteinContent: '  ' }],
    ['a list', ['200 kcal', '8 g protein']],
    ['only schema keys and a serving size', { '@type': 'NutritionInformation', servingSize: '1 bowl' }],
    ['an empty container or a boolean', { calories: {}, fatContent: false }]
  ])('show prints no nutrition for %s, as stats counts none', (_, nutrition) => {
    const result = runRecipes([{ title: 'Soup', nutrition }], 'show', 'Soup');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Soup');
    expect(result.stdout).not.toContain('Nutrition');
  });

  test('show prints only the nutrient values that stats counts', () => {
    const result = runRecipes([{ title: 'Soup', nutrition: {
      '@type': 'NutritionInformation', calories: '200 kcal', proteinContent: '', fatContent: 0, sugarContent: false
    } }], 'show', 'Soup');
    expect(result.stdout).toContain('Nutrition (per serving)');
    expect(result.stdout).toContain('calories: 200 kcal · fat: 0\n');
    expect(result.stdout).not.toContain('type');
    expect(result.stdout).not.toContain('protein');
    expect(result.stdout).not.toContain('sugar');
  });
});
