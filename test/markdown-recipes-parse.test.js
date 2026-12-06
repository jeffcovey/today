import { parseRecipe, parseDuration } from '../plugins/markdown-recipes/parse-recipe.js';

const RECIPE = `---
name: Butter Chickpeas
url: https://example.com/butter-chickpeas/
image:
  - https://example.com/a.jpg
  - https://example.com/b.jpg
author: Jane Cook
dateAdded: 2025-03-01
datePublished: 2024-02-01T10:00:00.000-05:00
recipeCategory: [dinner]
recipeCuisine: american, indian
keywords: [vegan]
recipeYield: "2"
prepTime: PT5M
cookTime: PT20M
totalTime: PT1H25M
nutrition:
  calories: 271 kcal
  proteinContent: 8 g
aggregateRating:
  ratingValue: 4.8
  ratingCount: 120
---

# Butter Chickpeas

![Butter Chickpeas](https://example.com/a.jpg)

A vegan twist on butter chicken.

## Ingredients

- 2 tbsp butter
- 1 small onion (diced)

## Instructions

### Sauce

1. Melt the butter.

### Chickpeas

1. Add the chickpeas.

## Notes

Use plain tomato sauce.
`;

describe('parseRecipe', () => {
  const recipe = parseRecipe(RECIPE, 'fallback');

  test('reads schema.org frontmatter', () => {
    expect(recipe).toMatchObject({
      title: 'Butter Chickpeas',
      url: 'https://example.com/butter-chickpeas/',
      image_url: 'https://example.com/a.jpg',
      author: 'Jane Cook',
      date_added: '2025-03-01',
      categories: ['dinner'],
      cuisines: ['american', 'indian'],
      keywords: ['vegan'],
      servings: '2',
      prep_time_minutes: 5,
      cook_time_minutes: 20,
      total_time_minutes: 85,
      rating: 4.8,
      calories: 271,
      protein_grams: 8
    });
    expect(recipe.extra).toMatchObject({ rating_count: 120, date_published: '2024-02-01T10:00:00.000-05:00' });
  });

  test('reads the body, skipping the photo line and prefixing sectioned steps', () => {
    expect(recipe.description).toBe('A vegan twist on butter chicken.');
    expect(recipe.ingredients).toEqual(['2 tbsp butter', '1 small onion (diced)']);
    expect(recipe.instructions).toEqual(['Sauce: Melt the butter.', 'Chickpeas: Add the chickpeas.']);
    expect(recipe.notes).toBe('Use plain tomato sauce.');
  });

  test('falls back to the heading, then the file name, for a recipe without frontmatter', () => {
    expect(parseRecipe('# Soup\n\nHot.\n', 'x').title).toBe('Soup');
    const bare = parseRecipe('Just some text.\n', 'Grandma Soup');
    expect(bare.title).toBe('Grandma Soup');
    expect(bare.ingredients).toEqual([]);
    expect(bare.calories).toBeNull();
  });

  test('keeps going when the frontmatter is not valid YAML', () => {
    const broken = parseRecipe('---\nname: [oops\n---\n# Pie\n', 'x');
    expect(broken.title).toBe('Pie');
    expect(broken.extra.frontmatter_error).toBeTruthy();
  });

  test('reads numbers with thousands separators or a leading abbreviation', () => {
    const r = parseRecipe('---\nnutrition:\n  calories: "1,250 kcal"\n  proteinContent: approx. 8 g\naggregateRating:\n  ratingValue: ".5"\n---\n', 'x');
    expect(r.calories).toBe(1250);
    expect(r.protein_grams).toBe(8);
    expect(r.rating).toBe(0.5);
  });

  test('reads schema.org ImageObject, author arrays and yield arrays', () => {
    const r = parseRecipe([
      '---',
      'image: {url: "https://example.com/c.jpg"}',
      'author: [{name: Ann Baker}, {name: Bo Chef}]',
      'recipeYield: ["4", "4 servings"]',
      '---',
      ''
    ].join('\n'), 'x');
    expect(r.image_url).toBe('https://example.com/c.jpg');
    expect(r.author).toBe('Ann Baker, Bo Chef');
    expect(r.servings).toBe('4');
    expect(parseRecipe('---\nimage: [{contentUrl: "https://example.com/d.jpg"}]\nauthor: {name: Ann Baker}\n---\n', 'x'))
      .toMatchObject({ image_url: 'https://example.com/d.jpg', author: 'Ann Baker' });
  });

  test('labels grouped ingredients with their group heading', () => {
    const r = parseRecipe('## Ingredients\n\n### Sauce\n\n- 1 cup tomato\n\n### Dough\n\n- 2 cups flour\n', 'x');
    expect(r.ingredients).toEqual(['Sauce: 1 cup tomato', 'Dough: 2 cups flour']);
  });

  test('joins wrapped lines and nested sub-items to their item', () => {
    const r = parseRecipe([
      '## Ingredients', '', '  - 1 egg', '  - 1 cup milk', '',
      '## Instructions', '', '1. Whisk the egg', '   with the milk.', '2. Bake:', '   - 10 minutes covered', '   - 5 uncovered', '3. Serve.'
    ].join('\n'), 'x');
    expect(r.ingredients).toEqual(['1 egg', '1 cup milk']);
    expect(r.instructions).toEqual(['Whisk the egg with the milk.', 'Bake: 10 minutes covered; 5 uncovered', 'Serve.']);
  });

  test('joins unindented lazy continuation lines to the list item above', () => {
    const r = parseRecipe([
      '## Ingredients', '- 1 cup flour, sifted', 'or cake flour', '- 1 egg', '',
      '## Instructions', '1. Mix the flour', 'and water.', '2. Bake', '', 'Serve warm.'
    ].join('\n'), 'x');
    expect(r.ingredients).toEqual(['1 cup flour, sifted or cake flour', '1 egg']);
    expect(r.instructions).toEqual(['Mix the flour and water.', 'Bake', 'Serve warm.']);
  });

  test('keeps unmarked lines as separate items when no list item precedes them', () => {
    const r = parseRecipe('## Ingredients\n1 cup flour\n2 eggs\n', 'x');
    expect(r.ingredients).toEqual(['1 cup flour', '2 eggs']);
  });

  test('keeps paragraphs and headings in notes', () => {
    const r = parseRecipe('## Notes\n\nFirst paragraph.\n\n\n### Storage\n\nKeeps two days.\n', 'x');
    expect(r.notes).toBe('First paragraph.\n\n### Storage\n\nKeeps two days.');
  });
});

describe('parseDuration', () => {
  test.each([
    ['PT25M', 25], ['PT1H', 60], ['PT8H10M', 490], ['PT3M40S', 4], ['P1D', 1440],
    ['25m', 25], ['1h 30m', 90], ['', null], ['about a while', null], [null, null],
    ['1.5 hours', 90], ['PT0.5H', 30], ['PT1.5M', 2], ['2.5 h 10 min', 160]
  ])('%s → %s', (text, minutes) => {
    expect(parseDuration(text)).toBe(minutes);
  });
});
