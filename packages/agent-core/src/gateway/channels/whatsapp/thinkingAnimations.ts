/**
 * Dynamic thinking verbs for WhatsApp editable progress drafts.
 *
 * The verb list is copied from Claude Code's `src/constants/spinnerVerbs.ts`
 * so long-running turns show lively, non-repeating status text inside a single
 * edited WhatsApp bubble while the model is thinking (before the first tool
 * call or text output arrives).
 */

export const DEFAULT_THINKING_ANIMATION_INTERVAL_MS = 3_500;

/**
 * Complete spinner verb list copied from Claude Code (`src/constants/spinnerVerbs.ts`).
 */
export const CLAUDE_CODE_THINKING_VERBS: readonly string[] = [
  'Accomplishing',
  'Actioning',
  'Actualizing',
  'Architecting',
  'Baking',
  'Beaming',
  "Beboppin'",
  'Befuddling',
  'Billowing',
  'Blanching',
  'Bloviating',
  'Boogieing',
  'Boondoggling',
  'Booping',
  'Bootstrapping',
  'Brewing',
  'Bunning',
  'Burrowing',
  'Calculating',
  'Canoodling',
  'Caramelizing',
  'Cascading',
  'Catapulting',
  'Cerebrating',
  'Channeling',
  'Channelling',
  'Choreographing',
  'Churning',
  'Clauding',
  'Coalescing',
  'Cogitating',
  'Combobulating',
  'Composing',
  'Computing',
  'Concocting',
  'Considering',
  'Contemplating',
  'Cooking',
  'Crafting',
  'Creating',
  'Crunching',
  'Crystallizing',
  'Cultivating',
  'Deciphering',
  'Deliberating',
  'Determining',
  'Dilly-dallying',
  'Discombobulating',
  'Doing',
  'Doodling',
  'Drizzling',
  'Ebbing',
  'Effecting',
  'Elucidating',
  'Embellishing',
  'Enchanting',
  'Envisioning',
  'Evaporating',
  'Fermenting',
  'Fiddle-faddling',
  'Finagling',
  'Flambéing',
  'Flibbertigibbeting',
  'Flowing',
  'Flummoxing',
  'Fluttering',
  'Forging',
  'Forming',
  'Frolicking',
  'Frosting',
  'Gallivanting',
  'Galloping',
  'Garnishing',
  'Generating',
  'Gesticulating',
  'Germinating',
  'Gitifying',
  'Grooving',
  'Gusting',
  'Harmonizing',
  'Hashing',
  'Hatching',
  'Herding',
  'Honking',
  'Hullaballooing',
  'Hyperspacing',
  'Ideating',
  'Imagining',
  'Improvising',
  'Incubating',
  'Inferring',
  'Infusing',
  'Ionizing',
  'Jitterbugging',
  'Julienning',
  'Kneading',
  'Leavening',
  'Levitating',
  'Lollygagging',
  'Manifesting',
  'Marinating',
  'Meandering',
  'Metamorphosing',
  'Misting',
  'Moonwalking',
  'Moseying',
  'Mulling',
  'Mustering',
  'Musing',
  'Nebulizing',
  'Nesting',
  'Newspapering',
  'Noodling',
  'Nucleating',
  'Orbiting',
  'Orchestrating',
  'Osmosing',
  'Perambulating',
  'Percolating',
  'Perusing',
  'Philosophising',
  'Photosynthesizing',
  'Pollinating',
  'Pondering',
  'Pontificating',
  'Pouncing',
  'Precipitating',
  'Prestidigitating',
  'Processing',
  'Proofing',
  'Propagating',
  'Puttering',
  'Puzzling',
  'Quantumizing',
  'Razzle-dazzling',
  'Razzmatazzing',
  'Recombobulating',
  'Reticulating',
  'Roosting',
  'Ruminating',
  'Sautéing',
  'Scampering',
  'Schlepping',
  'Scurrying',
  'Seasoning',
  'Shenaniganing',
  'Shimmying',
  'Simmering',
  'Skedaddling',
  'Sketching',
  'Slithering',
  'Smooshing',
  'Sock-hopping',
  'Spelunking',
  'Spinning',
  'Sprouting',
  'Stewing',
  'Sublimating',
  'Swirling',
  'Swooping',
  'Symbioting',
  'Synthesizing',
  'Tempering',
  'Thinking',
  'Thundering',
  'Tinkering',
  'Tomfoolering',
  'Topsy-turvying',
  'Transfiguring',
  'Transmuting',
  'Twisting',
  'Undulating',
  'Unfurling',
  'Unravelling',
  'Vibing',
  'Waddling',
  'Wandering',
  'Warping',
  'Whatchamacalliting',
  'Whirlpooling',
  'Whirring',
  'Whisking',
  'Wibbling',
  'Working',
  'Wrangling',
  'Zesting',
  'Zigzagging',
];

/**
 * 100 unique custom thinking verbs added on top of Claude Code's list.
 */
export const CUSTOM_THINKING_VERBS: readonly string[] = [
  'Aligning',
  'Assembling',
  'Auditing',
  'Balancing',
  'Blueprinting',
  'Braiding',
  'Brainstorming',
  'Brushing',
  'Buffering',
  'Building',
  'Calibrating',
  'Charting',
  'Checking',
  'Clarifying',
  'Classifying',
  'Clinking',
  'Clustering',
  'Coding',
  'Collecting',
  'Combining',
  'Comparing',
  'Compiling',
  'Connecting',
  'Consolidating',
  'Constructing',
  'Cross-checking',
  'Curating',
  'Debugging',
  'Decoding',
  'Deconstructing',
  'Deep-diving',
  'Designing',
  'Diagramming',
  'Digesting',
  'Dissecting',
  'Distilling',
  'Drafting',
  'Drilling',
  'Dusting',
  'Evaluating',
  'Examining',
  'Exploring',
  'Extracting',
  'Fact-checking',
  'Filtering',
  'Fine-tuning',
  'Finishing',
  'Fixing',
  'Focusing',
  'Framing',
  'Gathering',
  'Graphing',
  'Grounding',
  'Grouping',
  'Inspecting',
  'Integrating',
  'Investigating',
  'Iterating',
  'Jotting',
  'Knitting',
  'Laying-out',
  'Linking',
  'Listening',
  'Locating',
  'Mapping',
  'Matching',
  'Measuring',
  'Mending',
  'Merging',
  'Modeling',
  'Navigating',
  'Organizing',
  'Outlining',
  'Polishing',
  'Prepping',
  'Prioritizing',
  'Pruning',
  'Querying',
  'Reviewing',
  'Refining',
  'Researching',
  'Resolving',
  'Rewriting',
  'Routing',
  'Scanning',
  'Sculpting',
  'Searching',
  'Sequencing',
  'Shaping',
  'Sifting',
  'Simplifying',
  'Sorting',
  'Sourcing',
  'Structuring',
  'Summarizing',
  'Surveying',
  'Tidying',
  'Tracing',
  'Triangulating',
  'Verifying',
];

/**
 * Combined pool of Claude Code verbs plus our 100 unique custom verbs (286 total).
 */
export const ALL_THINKING_VERBS: readonly string[] = [
  ...CLAUDE_CODE_THINKING_VERBS,
  ...CUSTOM_THINKING_VERBS,
];

/**
 * Formats a thinking verb or progress label for a single WhatsApp draft bubble,
 * stripping duplicate trailing ellipses.
 */
export function formatThinkingDraftText(verbOrLabel: string): string {
  const clean = verbOrLabel.trim().replace(/(?:\.{2,}|…)+$/g, '').trim() || 'Thinking';
  return `⏳ _${clean}..._`;
}

export interface ThinkingVerbRotator {
  next(): string;
  current(): string;
  reset(): void;
}

/**
 * Picks verbs sequentially or randomly without repeating the immediately previous verb.
 */
export function createThinkingVerbRotator(options?: {
  readonly verbs?: readonly string[];
  readonly random?: () => number;
  readonly startIndex?: number;
}): ThinkingVerbRotator {
  const pool =
    options?.verbs && options.verbs.length > 0
      ? options.verbs
      : ALL_THINKING_VERBS;
  const random = options?.random ?? Math.random;
  let lastIndex = -1;
  let currentVerb = pool[0] ?? 'Thinking';

  const pickIndex = (): number => {
    if (pool.length <= 1) return 0;
    if (lastIndex === -1 && typeof options?.startIndex === 'number') {
      return ((Math.floor(options.startIndex) % pool.length) + pool.length) % pool.length;
    }
    const raw = Math.floor(Math.max(0, Math.min(0.999999, random())) * pool.length);
    if (raw === lastIndex) {
      return (raw + 1) % pool.length;
    }
    return raw;
  };

  return {
    next(): string {
      const idx = pickIndex();
      lastIndex = idx;
      currentVerb = pool[idx] ?? 'Thinking';
      return currentVerb;
    },
    current(): string {
      return currentVerb;
    },
    reset(): void {
      lastIndex = -1;
      currentVerb = pool[0] ?? 'Thinking';
    },
  };
}
