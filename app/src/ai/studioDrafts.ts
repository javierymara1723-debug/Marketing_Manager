import { ANGLES, VALLEY_CITIES } from "../domain/autopilot.ts";
import { PILLAR_TAG } from "../domain/linkedin.ts";
import { topicFromSystems, topicFromText, type Topic } from "../domain/planner.ts";
import { captionFingerprint } from "../domain/platformRules.ts";
import type { Language } from "../domain/rules.ts";
import { SITE_PAGES } from "../domain/sitePages.ts";
import { kindOf, type Batch, type BatchRequest, type BodyKind, type Draft, type DraftRequest, type DraftWriter } from "./drafts.ts";

type Pair<T> = Record<Language, T>;
type Lines = readonly [title: string, lesson: string];
type Tip = { match: RegExp; en: Lines; es: Lines; page?: string };

const TIPS: Record<Topic, Tip[]> = {
  metal: [
    { match: /hail|wind/, en: ["Can hail dent a metal roof?", "Hail can dent metal panels. A roofer can check whether marks are cosmetic or affect a seam."], es: ["¿El granizo abolla un techo de metal?", "Un golpe de granizo puede dejar una abolladura. Pide que revisen si afectó una unión del techo."], page: "/hail-damage-on-metal-roofs-in-mcallen/" },
    { match: /heat|reflective/, en: ["How does metal roofing handle heat?", "A reflective metal roof finish can absorb less sunlight. Ask which finishes are available for your roof."], es: ["¿Qué acabado de metal refleja el sol?", "El acabado ayuda a determinar cuánto calor absorbe el metal. Compara los acabados antes de elegir tu techo."], page: "/best-metal-roof-for-texas-heat/" },
    { match: /seam|fastener/, en: ["What is a standing seam roof?", "Standing seam roofing hides the fasteners under the ribs. Ask how the roof edges and seams are detailed."], es: ["¿Qué es un techo standing seam?", "En un techo standing seam, los paneles ocultan las fijaciones. Pregunta cómo se rematan las orillas."], page: "/standing-seam-vs-exposed-fastener-metal-roofing-mcallen/" },
    { match: /trim|flashing|ridge|annual|check|maintain/, en: ["Where can a metal roof leak?", "Transitions and flashing are worth a closer look when a metal roof leaks. Ask the roofer to show you photos."], es: ["¿Por dónde entra agua en el metal?", "Si aparece una gotera en un techo de metal, pide fotos de los remates alrededor de las uniones y las salidas."], page: "/metal-roof-maintenance-mcallen/" },
    { match: /loud|rain/, en: ["Are metal roofs loud in the rain?", "Roof decking and attic insulation affect how much rain you hear indoors under a metal roof."], es: ["¿Se oye la lluvia bajo techo de metal?", "El ruido que llega al interior también depende del aislamiento y de lo que hay debajo de los paneles."], page: "/are-metal-roofs-loud-in-the-rain/" },
    { match: /lasts|compared|color|curb/, en: ["What affects metal roof lifespan?", "A metal roof is a system of panels, fasteners and trim. Ask what maintenance the particular system needs."], es: ["¿Cuánto dura un techo de metal?", "Para comparar techos de metal, pregunta qué mantenimiento requieren las fijaciones, los paneles y los remates."], page: "/how-long-does-a-metal-roof-last-in-texas/" },
  ],
  shingles: [
    { match: /replace|sign|wind/, en: ["What do loose roof shingles mean?", "You may spot lifted or missing shingles from the ground. Ask a roofer to check what loosened them."], es: ["¿Qué indican las tejas levantadas?", "Desde el suelo puedes notar si faltan tejas asfálticas. Pide que revisen por qué se soltaron."], page: "/shingle-repair-mcallen/" },
    { match: /heat|sun|color/, en: ["How does heat affect shingles?", "Texas heat is one reason to compare the shingle system and attic ventilation together."], es: ["¿Cómo afecta el calor a las tejas?", "Al elegir tejas para el Valle, pregunta también cómo se ventila el ático en los días de calor."], page: "/best-asphalt-shingle-for-texas-heat/" },
    { match: /vent|attic/, en: ["What does a roof ridge vent do?", "A ridge vent gives attic air an exit. Ask what lets fresh air in lower down on the roof."], es: ["¿Para qué sirve un respiradero del techo?", "El aire del ático necesita salida y entrada. Pregunta cómo trabajan juntas las ventilas de tu techo."], page: "/roof-ventilation-mcallen/" },
    { match: /starter|drip|edge/, en: ["Where does roof drip edge go?", "Drip edge guides runoff away from the edge of a shingle roof. Ask how the edge is finished around your home."], es: ["¿Para qué sirve el goterón del techo?", "El goterón ayuda a dirigir el agua fuera del borde de las tejas. Pregunta cómo se remata ese borde."], page: "/roof-components-explained/" },
    { match: /yard|nails|day by day|takes/, en: ["What happens during shingle tear-off?", "Ask how the crew will protect your yard and check the roof deck once the old shingles are removed."], es: ["¿Qué revisan al quitar las tejas?", "Pide que te expliquen cómo van a proteger tu patio y revisar la madera antes de instalar tejas nuevas."], page: "/roof-replacement-property-protection-plan/" },
    { match: /underlay|papel/, en: ["What goes under asphalt shingles?", "Synthetic underlayment is a layer between the roof deck and shingles. Ask how it fits into the roofing system."], es: ["¿Qué va debajo de las tejas asfálticas?", "El papel sintético va entre la madera y las tejas. Pregunta cómo se integra con el resto de tu techo."], page: "/roof-underlayment-replacement-mcallen/" },
  ],
  stone_coated: [
    { match: /tile look|weight/, en: ["What is stone-coated steel roofing?", "Stone-coated steel panels can look like tile. Ask how the profile and weight compare for your home."], es: ["¿Qué es el techo de acero granulado?", "El acero con acabado de piedra puede parecer teja. Compara el perfil y el peso de los materiales."], page: "/clay-tile-vs-stone-coated-metal-tile-mcallen/" },
    { match: /hail|wind|lasts/, en: ["How do stone-coated panels hold up?", "Panel condition, flashing and how the panels are secured all matter when a roofer evaluates a stone-coated roof."], es: ["¿Qué revisan en un techo granulado?", "Pide fotos de cómo quedaron las uniones y los remates del acero con acabado de piedra, sobre todo tras una tormenta."], page: "/stone-coated-metal-roofing-mcallen/" },
    { match: /battens|install|sit/, en: ["What supports stone-coated panels?", "Some stone-coated steel systems use battens. Ask what supports and secures the panels in the system you choose."], es: ["¿Cómo se sostiene el acero granulado?", "Algunos techos de acero con acabado de piedra usan listones. Pregunta cómo se apoyan y se fijan los paneles."], page: "/stone-coated-metal-roofing-mcallen/" },
    { match: /color|profiles|walk|maintain/, en: ["How do you care for stone-coated steel?", "Keep a photo of the panel profile and finish. It helps a roofer identify what you have when a repair comes up."], es: ["¿Cómo cuidas un techo de acero granulado?", "Guarda una foto del perfil y del acabado. Le ayuda al techero a identificar el panel si necesitas una reparación."], page: "/stone-coated-metal-roofing-mcallen/" },
  ],
  flat: [
    { match: /water|pond|drain|scupper/, en: ["Why does water pool on flat roofs?", "Even a flat roof needs a path to a drain or scupper. Ask where the water is supposed to go after rain."], es: ["¿Por qué se encharca un techo plano?", "Un techo plano también necesita salida para la lluvia. Pregunta dónde debe desaguar antes de hablar de reparaciones."], page: "/commercial-roof-drain-scupper-checklist/" },
    { match: /parapet|edges|leak/, en: ["Why check flat roof edges?", "The junction at a parapet needs its own flashing detail. Ask how the roof meets the wall where it changes direction."], es: ["¿Por qué revisar el borde del techo plano?", "Donde la cubierta plana se une al muro, el remate ayuda a evitar filtraciones. Pide fotos de esa unión."], page: "/flat-roof-repair-mcallen/" },
    { match: /coating/, en: ["When do flat roof coatings help?", "A coating depends on the condition of the roof underneath. Ask what has to be repaired before coating."], es: ["¿Cuándo conviene recubrir un techo plano?", "Antes de elegir un recubrimiento, pregunta qué se debe reparar y si la superficie está en buenas condiciones."], page: "/commercial-roof-coatings-mcallen/" },
    { match: /inspect|repair|replace/, en: ["What does a flat roof inspection cover?", "Ask for photos of the drains, edges and penetrations when comparing options for a flat roof."], es: ["¿Qué incluye revisar un techo plano?", "Pide que el reporte señale los desagües, los remates y las salidas donde podrían entrar filtraciones."], page: "/commercial-roof-inspection-mcallen/" },
  ],
  tpo: [
    { match: /white|heat|long|wear/, en: ["Why are many TPO roofs white?", "A light-colored TPO membrane reflects more sunlight than a darker surface. Ask about options for your building."], es: ["¿Por qué suele ser blanco el TPO?", "Una membrana TPO clara ayuda a reflejar la luz del sol. Pregunta qué acabado conviene para tu edificio."], page: "/commercial-tpo-roofing-mcallen/" },
    { match: /seam|hot air|weld/, en: ["How are TPO roof seams joined?", "Installers weld TPO seams with hot air. Ask how the roofer checks the seams after welding."], es: ["¿Cómo se sellan las uniones de TPO?", "La membrana TPO se une con aire caliente. Pide que te expliquen cómo revisan la soldadura al terminar."], page: "/commercial-tpo-roofing-mcallen/" },
    { match: /unit|pipe|curb/, en: ["How does TPO seal around a pipe?", "Pipes and rooftop equipment need separate flashing details on a TPO roof. Ask for photos of those transitions."], es: ["¿Cómo rematan el TPO alrededor de tubos?", "Los tubos y equipos necesitan remates aparte en un techo TPO. Pide fotos de esos puntos antes de decidir."], page: "/commercial-roof-penetration-repair-checklist/" },
    { match: /over an old|tear|replace/, en: ["Can TPO go over an existing roof?", "The condition of the existing roof matters. Ask how moisture and soft areas will be checked before adding TPO."], es: ["¿Se puede poner TPO sobre otro techo?", "Antes de cubrir un techo existente, pregunta cómo van a detectar humedad y partes blandas."], page: "/commercial-tpo-roofing-mcallen/" },
  ],
  tile: [
    { match: /crack|slip|replace|matching/, en: ["What if a roof tile slips?", "A slipped tile can expose the layers below. If you spot it from the ground, ask for a closer inspection."], es: ["¿Qué pasa si se mueve una teja?", "Desde el suelo puedes notar una teja fuera de lugar. Pide una revisión de lo que quedó expuesto."], page: "/tile-roof-repair-mcallen/" },
    { match: /under|wears/, en: ["What sits under roof tiles?", "A tile roof has a separate water-shedding layer below the tiles. Ask what an inspection reveals about that layer."], es: ["¿Qué protege el techo bajo la teja?", "Además de la teja, hay una barrera debajo que ayuda a dirigir el agua. Pide fotos de su estado."], page: "/what-tile-roof-underlayment-failure-looks-like/" },
    { match: /walk|maintenance|inspection/, en: ["What should a tile roof check show?", "From the ground, note visible gaps in the lines of tile. A roofer can check the areas hidden from view."], es: ["¿Qué puedes notar en un techo de teja?", "Mira desde el suelo si alguna fila perdió su forma. Un techero puede revisar los puntos que no alcanzas a ver."], page: "/tile-roof-inspection-mcallen/" },
  ],
  gutters: [
    { match: /overflow|downspout|splash/, en: ["Why are the gutters overflowing?", "Watch where the downspout drains from the yard after rain. Water gathering near the wall is worth asking about."], es: ["¿Por qué se desborda la canaleta?", "Después de la lluvia, fíjate desde el patio hacia dónde sale el agua. Pregunta si se puede alejar de la pared."], page: "/gutters-contractor-mcallen/" },
    { match: /seamless|sectional/, en: ["Where do seamless gutters have joints?", "A seamless gutter can still have joints at corners and outlets. Ask how those connections will be sealed."], es: ["¿Dónde se unen las canaletas continuas?", "Aunque el tramo sea continuo, las esquinas y salidas tienen uniones. Pregunta cómo las van a sellar."], page: "/popular-gutter-styles-mcallen-home/" },
    { match: /guards|clean|rainy/, en: ["Do gutter guards stop all debris?", "Gutter guards can cut down on some debris. Ask what maintenance the gutter and downspout still need."], es: ["¿Las canaletas necesitan rejillas?", "Una rejilla atrapa parte de las hojas. Pregunta qué mantenimiento siguen necesitando las canaletas y sus bajantes."], page: "/gutters-contractor-mcallen/" },
  ],
  tips: [
    { match: /storm|hail|wind/, en: ["What to check after a roof storm?", "Once the weather clears, look for loose material from the yard or new stains inside. Keep dated photos for reference."], es: ["¿Qué revisar después de la tormenta?", "Cuando pase la tormenta, mira desde el patio si hay material suelto y revisa si salieron manchas adentro. Toma fotos con fecha."], page: "/storm-damage-repair-mcallen/" },
    { match: /estimate|hiring|contractor/, en: ["What should a roof estimate include?", "Ask which materials and repairs are included in the written estimate. The scope helps you compare bids."], es: ["¿Qué debe decir un presupuesto de techo?", "Pide por escrito qué materiales y reparaciones incluye. Así puedes comparar las propuestas con calma."], page: "/roofing-estimate-exclusions-checklist/" },
    { match: /attic|problem|inspection/, en: ["What can a ceiling stain tell you?", "Write down when you first saw a stain and whether it changes after rain. That gives your roofer a starting point."], es: ["¿Qué significa una mancha en el techo?", "Anota cuándo viste la mancha y si cambió después de llover. Ese dato ayuda a orientar la revisión."], page: "/roof-leak-log-before-inspection/" },
  ],
  other: [
    { match: /inspect|roof/, en: ["What to ask at a roof inspection?", "Ask which parts of the roof were checked and what the roofer can show you in photos."], es: ["¿Qué preguntar al revisar tu techo?", "Pide que te expliquen qué partes revisaron y que te muestren fotos de los detalles."], page: "/roof-inspection-limitations-checklist/" },
    { match: /repair|estimate/, en: ["What belongs in a roof repair plan?", "Ask for the repair area and materials in writing. Photos can help you understand where the work will be done."], es: ["¿Qué lleva un plan para reparar tu techo?", "Pide que la propuesta ubique la reparación y describa los materiales. Las fotos ayudan a entender el trabajo."], page: "/roof-repair-photo-checklist/" },
    { match: /rain|leak/, en: ["When does a roof leak show up?", "When you see a new stain indoors, note whether it appeared during rain or later. Share that timeline with your roofer."], es: ["¿Cuándo apareció la gotera?", "Anota si la mancha salió mientras llovía o después. Cuéntale ese detalle al techero al pedir una revisión."], page: "/roof-leak-log-before-inspection/" },
  ],
};

const TAGS: Record<Topic, Pair<string>> = {
  metal: { en: "MetalRoofing", es: "TechosDeMetal" },
  shingles: { en: "AsphaltShingles", es: "TejasAsfalticas" },
  stone_coated: { en: "StoneCoatedSteel", es: "AceroGranulado" },
  flat: { en: "FlatRoof", es: "TechoPlano" },
  tpo: { en: "TpoRoof", es: "TechosTPO" },
  tile: { en: "TileRoof", es: "TechosDeTeja" },
  gutters: { en: "GutterCare", es: "Canaletas" },
  tips: { en: "RoofCare", es: "CuidadoDelTecho" },
  other: { en: "RoofInspection", es: "RevisionDelTecho" },
};

const FOLLOW_UP: Pair<readonly string[]> = {
  en: [
    "Ask what the roof inspection will cover.",
    "Ask the roofer to show you that detail in a photo.",
    "Ask how that detail affects the repair options.",
    "Ask which part needs attention first.",
    "Ask what a roofer would check before recommending work.",
    "Ask what you can verify safely from the ground.",
    "Ask which details will be included in the written scope.",
    "Bring your questions and any dated photos to the inspection.",
  ],
  es: [
    "Pregunta qué partes incluye la revisión.",
    "Pide una foto de ese detalle para entenderlo mejor.",
    "Pregunta cómo afecta ese detalle las opciones de reparación.",
    "Pide que te expliquen qué parte necesita atención primero.",
    "Pregunta qué revisaría un techero antes de recomendar un trabajo.",
    "Pregunta qué puedes revisar desde el suelo.",
    "Pide que ese detalle quede por escrito en la propuesta.",
    "Ten a la mano tus preguntas y fotos con fecha para la revisión.",
  ],
};

const FINISHED: Tip[] = [
  {
    match: /./,
    en: ["What makes a finished roof stand out?", "A finished roof is easy to appreciate from the ground. Notice where the roof lines meet at the edges."],
    es: ["¿Qué destaca en un techo terminado?", "Desde el suelo se aprecia cómo se juntan las líneas del techo en las orillas."],
  },
  {
    match: /./,
    en: ["How does roof color change the look?", "Look at the roof color alongside the trim and siding. Together they set the look of the exterior."],
    es: ["¿Cómo cambia la vista el color del techo?", "Fíjate cómo se ve el color del techo junto a los remates y las paredes de la casa."],
  },
  {
    match: /./,
    en: ["How does a roof finish catch light?", "Light changes how a roof finish looks from the street. The roof profile makes a difference, too."],
    es: ["¿Cómo se ve el acabado con distinta luz?", "La luz y el perfil cambian cómo se ve el acabado del techo desde la calle."],
  },
];

const FINISHED_FOLLOW_UP: Pair<readonly string[]> = {
  en: ["Ask which profiles are available.", "Ask to see a sample outdoors.", "See how the roof lines complement the exterior."],
  es: ["Pregunta qué perfiles hay disponibles.", "Pide ver una muestra a la luz del día.", "Fíjate cómo combina el techo con el exterior."],
};

const LINKEDIN: Record<"hiring" | "care", Pair<readonly string[]>> = {
  // Sales reps are 1099 contractors (George, Dec 22): never "hiring" or "job"; lead with his message.
  hiring: {
    en: [
      "Marva Roofing brings you on, trains and supports you for a successful sales career in the Rio Grande Valley. We look for people who show up, communicate clearly and help homeowners understand their options. We train you on roof systems, inspections and photo reports. Pay is commission-based.",
      "Looking for a sales career in the Rio Grande Valley? Marva Roofing brings you on, trains and supports you. You learn to explain roof inspections and photo reports to homeowners, and you earn commission on every roof you sell. Bilingual communication is a plus.",
    ],
    es: [
      "En Marva Roofing te sumamos al equipo, te entrenamos y te apoyamos para una carrera exitosa en ventas en el Valle del Río Grande. Buscamos gente responsable que sepa escuchar y explicar opciones. Te capacitamos en sistemas de techo, inspecciones y reportes con fotos. Ganas por comisión.",
      "¿Buscas una carrera en ventas en el Valle del Río Grande? En Marva Roofing te sumamos al equipo, te entrenamos y te apoyamos. Aprendes a explicar inspecciones de techos y reportes con fotos, y ganas comisión por cada techo que vendes. Hablar inglés y español es una ventaja.",
    ],
  },
  care: {
    en: [
      "A clear photo report helps a Rio Grande Valley property owner understand the roof work. At Marva Roofing we share photos of what we found and what was repaired, so you can keep a record.",
      "When you manage a property in the Rio Grande Valley, photos help with follow-up after a roof repair. Marva Roofing shares what we found and what was repaired.",
    ],
    es: [
      "En el Valle del Río Grande, un reporte con fotos ayuda a entender el trabajo del techo. En Marva Roofing te mostramos lo que encontramos y lo que reparamos para que te quede un registro.",
      "Si administras una propiedad en el Valle del Río Grande, guarda fotos de las reparaciones. Marva Roofing te muestra qué encontramos y qué se reparó.",
    ],
  },
};

const sentence = (s: string) => s.trim().match(/^.*?[.!?](?=\s|$)/)?.[0] ?? s.trim();
const shortTitle = (s: string) => s.length <= 43 ? s : s.slice(0, 43).replace(/\s+\S*$/, "");
const cityOf = (angle: string) => VALLEY_CITIES.find((city) => angle.includes("Name " + city + " (a Valley city we serve)") || angle.includes("Name " + city + " and the Valley."));
const localQuestion = (title: string, city: string | undefined, l: Language) => {
  if (!city) return title;
  return l === "en" ? city + " homeowners — " + title : "En " + city + " — " + title;
};

function hash(s: string): number {
  let n = 0;
  for (const char of s) n = (Math.imul(31, n) + char.charCodeAt(0)) >>> 0;
  return n;
}

type Context = Pick<DraftRequest, "mediaFacts" | "angle" | "roofSystem" | "mediaKey" | "history">;

function topicOf({ angle, roofSystem, mediaFacts }: Context): Topic {
  if (angle?.startsWith("Storm check after the weather:")) return "tips";
  if (roofSystem !== undefined) return topicFromSystems([roofSystem]) ?? "other";
  return topicFromSystems(mediaFacts.map(topicFromText)) ?? "other";
}

function choose<T>(xs: readonly T[], n: number): T {
  return xs[n % xs.length]!;
}

function rotate<T>(xs: readonly T[], n: number): T[] {
  const start = n % xs.length;
  return [...xs.slice(start), ...xs.slice(0, start)];
}

function writeBody(ctx: Context, lang: Language, kind: BodyKind, allowedPages: readonly string[], previousBody?: string | null) {
  const angle = ctx.angle ?? "";
  const topic = topicOf(ctx);
  const seed = hash([ctx.mediaKey, angle, kind].join("/"));
  const city = cityOf(angle);
  const outline = ANGLES[topic].find((item) => angle.includes("Main point: " + item + "."));
  const options = previousBody ? [previousBody] : [];
  const history = (ctx.history ?? []).filter((item) => item.language === lang);
  const recentOpenings = new Set(history.filter((item) => item.topicTag === TAGS[topic][lang]).slice(0, 6).map((item) => captionFingerprint(sentence(item.body))));
  const used = new Set([...history.map((item) => item.body), ...options].map(captionFingerprint));
  const pillar = kind === "linkedin" && angle.startsWith("LinkedIn, recruiting roofing sales reps") ? "hiring"
    : kind === "linkedin" && angle.startsWith("LinkedIn, how Marva takes care of customers") ? "care" : null;
  if (pillar) {
    const bodies = rotate(LINKEDIN[pillar][lang], seed);
    const body = bodies.find((copy) => !used.has(captionFingerprint(copy)));
    if (body) return { body, title: "", topicTag: PILLAR_TAG[pillar][lang], sitePath: null };
    const follow = rotate(FOLLOW_UP[lang], seed);
    for (const copy of bodies)
      for (const end of follow) {
        const candidate = copy + " " + end;
        if (!used.has(captionFingerprint(candidate))) return { body: candidate, title: "", topicTag: PILLAR_TAG[pillar][lang], sitePath: null };
      }
  }

  const tips = rotate(TIPS[topic], seed);
  const preferred = tips.find((tip) => tip.match.test(outline ?? angle));
  const showcase = /^(A short showcase reel|An Instagram showcase photo post|A Pinterest pin) /.test(angle);
  const ordered = showcase ? rotate(FINISHED, seed) : preferred ? [preferred, ...tips.filter((tip) => tip !== preferred)] : tips;

  const drafts = ordered.flatMap((tip) => {
    const [title, lesson] = tip[lang];
    const sitePath = [tip.page, "/free-roof-inspection-mcallen/", "/"].find((p) => p && allowedPages.includes(p)) ?? null;
    const premise = localQuestion(title, city, lang);
    const valley = lang === "en" ? "For building owners in the Rio Grande Valley, " : "Para quienes administran un edificio en el Valle del Río Grande, ";
    const lead = kind === "linkedin" ? (lang === "en" ? "Rio Grande Valley building owners — " : "Para edificios del Valle del Río Grande — ") + title : premise;
    const idea = sentence(lesson);
    return rotate(showcase ? FINISHED_FOLLOW_UP[lang] : FOLLOW_UP[lang], seed).flatMap((ask, index) => {
      const body = kind === "reel" ? [
        lead + " " + idea,
        idea + " " + ask,
      ] : kind === "google" ? [
        lead + " " + idea + " " + ask,
        idea + " " + ask,
      ] : [
        lead + " " + lesson,
        lead + " " + idea + " " + ask,
        kind === "linkedin" ? valley + idea[0]!.toLowerCase() + idea.slice(1) + " " + ask : lesson + " " + ask,
      ];
      if (kind === "reel" && index > 0) body.shift();
      return body.map((copy) => ({ body: copy, title: shortTitle(title), topicTag: TAGS[topic][lang], sitePath }));
    });
  });
  const possible = drafts.filter((draft) => (kind !== "reel" || draft.body.length <= 220) && !used.has(captionFingerprint(draft.body)));
  const next = possible.find((draft) => !recentOpenings.has(captionFingerprint(sentence(draft.body)))) ?? possible[0];
  if (!next) throw new Error("All Studio captions for this topic were used recently. Add a fresh draft.");
  return next;
}

export class StudioDraftWriter implements DraftWriter {
  readonly usesRoofMetadata = true;

  async write(req: DraftRequest): Promise<Draft> {
    const draft = writeBody(req, req.language, kindOf(req.platform), SITE_PAGES, req.previousBody);
    const video = kindOf(req.platform) === "reel";
    return { ...draft, sitePath: req.platform === "gbp_post" ? draft.sitePath : null, title: video ? draft.title : "", hook: video ? draft.title : "" };
  }

  async writeBatch(req: BatchRequest): Promise<Batch> {
    const body = { facebook: { en: "", es: "" }, google: { en: "", es: "" }, reel: { en: "", es: "" }, linkedin: { en: "", es: "" } };
    const tags = { en: "", es: "" };
    const titles = { en: "", es: "" };
    const spoken = { en: "", es: "" };
    let link = "";
    for (const kind of req.kinds)
      for (const lang of req.languages) {
        const draft = writeBody(req, lang, kind, req.sitePages);
        body[kind][lang] = draft.body;
        tags[lang] = draft.topicTag;
        if (kind === "google") link ||= draft.sitePath ?? "";
        if (kind === "reel") {
          titles[lang] = draft.title;
          spoken[lang] = sentence(draft.body);
        }
      }
    const hooks = req.kinds.includes("reel") ? [{ text: titles.en, say: spoken.en, textEs: titles.es, sayEs: spoken.es }] : [];
    return { body, tags, titles, hooks, link };
  }
}
