-- =====================================================================
-- M01-traits — curated field-mark seed (issue #736)
--
-- 18 commonly-observed MX species, EN + ES, 3-5 marks each.
-- Idempotent (ON CONFLICT DO UPDATE). Applied by db-apply.yml after the
-- schema, like seed-badges.sql (docs/runbooks/seeds.md); run it after
-- supabase-schema.sql. Rows go into taxon_traits_curated by scientific
-- name; link_curated_taxon_traits() and a trigger on taxa copy them into
-- taxon_traits whenever the taxon exists, now or later.
--
-- Picking criteria for v1 — well-known to MX observers, taxonomically
-- diverse (plants / mammals / birds / reptiles / insects / fungi),
-- and with stable scientific names. Expand the catalogue via M24
-- admin once the editor UI ships.
--
-- Marks are intentionally short. They are *not* a description; they
-- are the 3-5 things you actually look at to confirm the AI's guess
-- against the photo. Source URLs link out to a non-Wikipedia source
-- where possible (Naturalista, EncicloVida, Flora del Bajío).
-- =====================================================================

-- One transaction: the file's rows go into a temporary table first, so
-- rows removed from this file can be removed from the database too.
BEGIN;

CREATE TEMP TABLE taxon_traits_seed (
  scientific_name text NOT NULL,
  lang            text NOT NULL,
  trait_marks     text[] NOT NULL,
  source_url      text
) ON COMMIT DROP;

INSERT INTO taxon_traits_seed (scientific_name, lang, trait_marks, source_url) VALUES
      -- ── Mammals ────────────────────────────────────────────────
      ('Didelphis virginiana', 'en', ARRAY[
        'Naked, black ears',
        'Long, scaly, nearly hairless prehensile tail',
        'White face, pointed snout, pink nose',
        'Body fur is grizzled grey-white',
        'Five toes per foot; clawless opposable thumb on hindfoot'
      ], 'https://www.naturalista.mx/taxa/42652'),
      ('Didelphis virginiana', 'es', ARRAY[
        'Orejas negras y sin pelo',
        'Cola larga, escamosa, prensil y casi sin pelo',
        'Cara blanca, hocico puntiagudo, nariz rosada',
        'Pelaje gris-blanco entrecano',
        'Cinco dedos por pata; pulgar oponible sin uña en patas traseras'
      ], 'https://www.naturalista.mx/taxa/42652'),
      ('Procyon lotor', 'en', ARRAY[
        'Black "bandit" mask across the eyes',
        'Bushy tail with 4-10 black rings',
        'Grizzled grey to brownish coat',
        'Long, dexterous front paws',
        'Pointed muzzle; white face around the mask'
      ], 'https://www.naturalista.mx/taxa/41663'),
      ('Procyon lotor', 'es', ARRAY[
        'Antifaz negro alrededor de los ojos',
        'Cola tupida con 4 a 10 anillos negros',
        'Pelaje gris a pardo, entrecano',
        'Patas delanteras largas y muy hábiles',
        'Hocico puntiagudo; cara blanca alrededor del antifaz'
      ], 'https://www.naturalista.mx/taxa/41663'),
      ('Sciurus aureogaster', 'en', ARRAY[
        'Grizzled grey back, often with coloured patches',
        'Belly white, orange or deep chestnut',
        'Tail nearly as long as head and body',
        'Lives in woodland, including oak and pine-oak forest',
        'Diurnal; mostly high in the tree canopy'
      ], 'https://www.naturalista.mx/taxa/46009'),
      ('Sciurus aureogaster', 'es', ARRAY[
        'Dorso gris entrecano, a menudo con manchas de color',
        'Vientre blanco, anaranjado o castaño oscuro',
        'Cola casi tan larga como la cabeza y el cuerpo',
        'Vive en bosques, incluidos los de encino y pino-encino',
        'Diurna; pasa casi todo el tiempo en la copa de los árboles'
      ], 'https://www.naturalista.mx/taxa/46009'),

      -- ── Birds ──────────────────────────────────────────────────
      ('Buteo jamaicensis', 'en', ARRAY[
        'Brick-red tail visible from above on adults',
        'Dark band across a pale belly',
        'Broad wings; soars with wings in a shallow V',
        'Hoarse, descending "keeeer" scream',
        'Often perched on roadside poles'
      ], 'https://www.naturalista.mx/taxa/5212'),
      ('Buteo jamaicensis', 'es', ARRAY[
        'Cola rojo ladrillo visible por arriba en adultos',
        'Banda oscura sobre el vientre claro',
        'Alas anchas; planea con las alas en V abierta',
        'Grito ronco y descendente, "kiiiiir"',
        'Frecuente posado en postes junto a caminos'
      ], 'https://www.naturalista.mx/taxa/5212'),
      ('Quiscalus mexicanus', 'en', ARRAY[
        'Male: glossy black with a purple-blue sheen',
        'Long, keel-shaped (V) tail',
        'Adults: bright yellow eyes',
        'Female: smaller, brown, buff eyebrow and breast',
        'Loud, varied calls; common in towns and parks'
      ], 'https://www.naturalista.mx/taxa/9607'),
      ('Quiscalus mexicanus', 'es', ARRAY[
        'Macho: negro brillante con reflejos azul violáceo',
        'Cola larga en forma de quilla (V)',
        'Adultos: ojos amarillo brillante',
        'Hembra: más pequeña, parda, ceja y pecho ocráceos',
        'Cantos fuertes y variados; común en pueblos y parques'
      ], 'https://www.naturalista.mx/taxa/9607'),
      ('Cyanocorax yncas', 'en', ARRAY[
        'Bright green back and wings',
        'Yellow underparts and outer tail feathers',
        'Black throat patch',
        'Blue crown and cheeks',
        'Noisy groups; lowland to humid highland woods'
      ], 'https://www.naturalista.mx/taxa/8474'),
      ('Cyanocorax yncas', 'es', ARRAY[
        'Dorso y alas verde brillante',
        'Vientre y plumas externas de la cola amarillos',
        'Parche negro en la garganta',
        'Corona y mejillas azules',
        'Grupos ruidosos; de tierras bajas a bosques húmedos de montaña'
      ], 'https://www.naturalista.mx/taxa/8474'),
      ('Pitangus sulphuratus', 'en', ARRAY[
        'Bright yellow belly and breast',
        'Black head with a bold white eyebrow stripe',
        'Brown back; wings and tail edged rusty-red',
        'Stout black bill',
        'Loud "kis-ka-DEE" call'
      ], 'https://www.naturalista.mx/taxa/16956'),
      ('Pitangus sulphuratus', 'es', ARRAY[
        'Vientre y pecho amarillo vivo',
        'Cabeza negra con ceja blanca marcada',
        'Dorso pardo; alas y cola con bordes rojizos',
        'Pico negro y robusto',
        'Llamado fuerte "kis-ka-DI"'
      ], 'https://www.naturalista.mx/taxa/16956'),

      -- ── Reptiles ───────────────────────────────────────────────
      ('Iguana iguana', 'en', ARRAY[
        'Row of spines along the back and tail',
        'Large round scale (subtympanic plate) below the ear',
        'Often green; breeding males can turn orange',
        'Very long tail with dark bands',
        'Large dewlap under the chin'
      ], 'https://www.naturalista.mx/taxa/35342'),
      ('Iguana iguana', 'es', ARRAY[
        'Cresta de espinas de la cabeza a la cola',
        'Escama grande y redonda (subtimpánica) bajo el oído',
        'Suele ser verde; los machos se tornan naranjas en celo',
        'Cola muy larga con bandas oscuras',
        'Gran papada bajo la barbilla'
      ], 'https://www.naturalista.mx/taxa/35342'),
      ('Sceloporus magister', 'en', ARRAY[
        'Robust body with large, pointed, keeled scales',
        'Black wedge on each side of the neck (adults)',
        'Males: blue belly patches edged in black',
        'Males: blue-violet throat patch',
        'Basks on rocks, trees or walls in desert'
      ], 'https://www.naturalista.mx/taxa/1673443'),
      ('Sceloporus magister', 'es', ARRAY[
        'Cuerpo robusto con escamas grandes, puntiagudas y aquilladas',
        'Cuña negra a cada lado del cuello (adultos)',
        'Machos: parches azules en el vientre, ribete negro',
        'Machos: mancha azul-violeta en la garganta',
        'Se asolea en rocas, árboles o muros del desierto'
      ], 'https://www.naturalista.mx/taxa/1673443'),
      ('Crotalus atrox', 'en', ARRAY[
        'Brown diamond blotches down the back',
        'Black-and-white banded ("coon") tail before the rattle',
        'Triangular head, vertical pupils',
        'Coils and rattles when threatened',
        'Northern MX deserts, scrub and rocky hillsides'
      ], 'https://www.naturalista.mx/taxa/30764'),
      ('Crotalus atrox', 'es', ARRAY[
        'Manchas café en forma de diamante en el dorso',
        'Cola con anillos blancos y negros antes del cascabel',
        'Cabeza triangular, pupilas verticales',
        'Se enrosca y hace sonar el cascabel si se le amenaza',
        'Desiertos, matorral xerófilo y laderas rocosas del norte de MX'
      ], 'https://www.naturalista.mx/taxa/30764'),

      -- ── Insects ────────────────────────────────────────────────
      ('Apis mellifera', 'en', ARRAY[
        'Hairy brown thorax',
        'Abdomen banded dull yellow and brown',
        'Two pairs of wings, hooked together in flight',
        'Carries pollen in baskets on the hind legs',
        'Smaller and slimmer than bumblebees'
      ], 'https://www.naturalista.mx/taxa/47219'),
      ('Apis mellifera', 'es', ARRAY[
        'Tórax pardo y peludo',
        'Abdomen con bandas amarillo opaco y pardo',
        'Dos pares de alas unidas por ganchos al volar',
        'Lleva polen en canastas de las patas traseras',
        'Más pequeña y delgada que los abejorros'
      ], 'https://www.naturalista.mx/taxa/47219'),
      ('Danaus plexippus', 'en', ARRAY[
        'Bright orange wings with black veins',
        'Black wing borders with two rows of small white spots',
        'Wingspan about 9-10 cm',
        'Flaps, then glides on flat wings',
        'Caterpillars feed only on milkweeds'
      ], 'https://www.naturalista.mx/taxa/48662'),
      ('Danaus plexippus', 'es', ARRAY[
        'Alas naranja brillante con venas negras',
        'Bordes negros con dos hileras de puntos blancos',
        'Envergadura de unos 9-10 cm',
        'Aletea y luego planea con las alas extendidas',
        'Las orugas solo comen algodoncillos (asclepias)'
      ], 'https://www.naturalista.mx/taxa/48662'),

      -- ── Plants ─────────────────────────────────────────────────
      ('Bougainvillea spectabilis', 'en', ARRAY[
        'Showy pink, magenta or purple bracts around the flowers',
        'Small white true flowers inside the bracts',
        'Thorny, woody stems',
        'Woody vine or shrub that scrambles over other plants',
        'Oval to heart-shaped leaves, smooth or hairy'
      ], 'https://www.naturalista.mx/taxa/62949'),
      ('Bougainvillea spectabilis', 'es', ARRAY[
        'Brácteas vistosas rosas, magenta o moradas alrededor de las flores',
        'Flores verdaderas pequeñas y blancas dentro de las brácteas',
        'Tallos leñosos con espinas',
        'Arbusto o enredadera que se apoya sobre otras plantas',
        'Hojas elípticas a acorazonadas, lisas o pubescentes'
      ], 'https://www.naturalista.mx/taxa/62949'),
      ('Agave americana', 'en', ARRAY[
        'Large, fleshy grey-green leaves around a centre',
        'Sharp terminal spine on each leaf tip',
        'Prickly, toothed leaf margins',
        'Flower stalk 8-10 m tall, once at the end of its life',
        'Very short stem; leaves rise from ground level'
      ], 'https://www.naturalista.mx/taxa/64103'),
      ('Agave americana', 'es', ARRAY[
        'Hojas grandes, carnosas, verde grisáceo, en espiral',
        'Espina terminal puntiaguda en la punta de cada hoja',
        'Bordes de las hojas con espinas o dientes',
        'Escapo floral de 8-10 m; florece una sola vez',
        'Tallo muy corto; hojas desde el suelo'
      ], 'https://www.naturalista.mx/taxa/64103'),
      ('Opuntia ficus-indica', 'en', ARRAY[
        'Flat, oval pads ("nopales") joined in segments',
        'Pads dotted with tufts of tiny hair-like prickles (glochids)',
        'Spineless varieties are widely grown',
        'Flowers yellow to red',
        'Fruits (tunas) green, yellow-orange or red when ripe'
      ], 'https://www.naturalista.mx/taxa/64119'),
      ('Opuntia ficus-indica', 'es', ARRAY[
        'Pencas planas y ovaladas (nopales) unidas en segmentos',
        'Pencas con mechones de espinas diminutas (gloquidios)',
        'Se cultivan variedades sin espinas',
        'Flores de amarillas a rojas',
        'Tunas verdes, amarillas-anaranjadas o rojas al madurar'
      ], 'https://www.naturalista.mx/taxa/64119'),
      ('Pinus montezumae', 'en', ARRAY[
        'Needles in bundles of 5 (sometimes 4-6)',
        'Long needles, usually 15-35 cm',
        'Old trees: grey-brown bark in deeply fissured plates',
        'Ovoid, slightly curved cones, 8-20 cm long',
        'Pine-oak mountain forests, mostly 2000-3200 m'
      ], 'https://www.naturalista.mx/taxa/135766'),
      ('Pinus montezumae', 'es', ARRAY[
        'Acículas en grupos de 5 (a veces 4-6)',
        'Acículas largas, por lo general de 15 a 35 cm',
        'Árboles viejos: corteza pardo-grisácea en placas con fisuras profundas',
        'Conos ovoides, algo curvos, de 8 a 20 cm',
        'Bosques de pino-encino de montaña, sobre todo 2000-3200 m'
      ], 'https://www.naturalista.mx/taxa/135766'),
      ('Tillandsia recurvata', 'en', ARRAY[
        'Ball-shaped clumps, golf-ball to football size',
        'Grey-green, narrow, curling leaves',
        'Epiphyte: clings to bark or wires, not rooted in soil',
        'Tiny blue to violet flowers'
      ], 'https://www.naturalista.mx/taxa/84002'),
      ('Tillandsia recurvata', 'es', ARRAY[
        'Matas en forma de bola, de pelota de golf a balón',
        'Hojas estrechas, grisáceas y rizadas',
        'Epífita: se fija a cortezas o cables, sin raíz en el suelo',
        'Florecitas azules a violetas'
      ], 'https://www.naturalista.mx/taxa/84002'),

      -- ── Fungi ──────────────────────────────────────────────────
      ('Amanita muscaria', 'en', ARRAY[
        'Bright red cap fading to orange, about 5-30 cm wide',
        'White to yellowish warts (veil remnants) on the cap',
        'White gills, free from the stem',
        'Skirt-like ring on the stem; bulbous base',
        'Grows with pines, oaks, firs and birches'
      ], 'https://www.naturalista.mx/taxa/48715'),
      ('Amanita muscaria', 'es', ARRAY[
        'Sombrero rojo escarlata que vira a naranja, de 5 a 30 cm',
        'Verrugas blancas a amarillentas (restos del velo) en el sombrero',
        'Láminas blancas, libres del tallo',
        'Anillo membranoso en el tallo; base bulbosa',
        'Asociada a pinos, encinos, abetos y abedules'
      ], 'https://www.naturalista.mx/taxa/48715')
ON CONFLICT DO NOTHING;

INSERT INTO public.taxon_traits_curated (scientific_name, lang, trait_marks, source_url)
SELECT scientific_name, lang, trait_marks, source_url FROM taxon_traits_seed
ON CONFLICT (scientific_name, lang) DO UPDATE
SET trait_marks = EXCLUDED.trait_marks,
    source_url  = EXCLUDED.source_url,
    updated_at  = now()
WHERE (public.taxon_traits_curated.trait_marks, public.taxon_traits_curated.source_url)
      IS DISTINCT FROM (EXCLUDED.trait_marks, EXCLUDED.source_url);

-- A row removed from this file stops being curated, and the copy it made
-- goes with it unless an expert edited that copy (updated_by set).
DELETE FROM public.taxon_traits tt
 USING public.taxa t, public.taxon_traits_curated c
 WHERE tt.taxon_id = t.id
   AND c.scientific_name = t.scientific_name
   AND c.lang = tt.lang
   AND tt.updated_by IS NULL
   AND NOT EXISTS (SELECT 1 FROM taxon_traits_seed s WHERE s.scientific_name = c.scientific_name AND s.lang = c.lang);
DELETE FROM public.taxon_traits_curated c
 WHERE NOT EXISTS (SELECT 1 FROM taxon_traits_seed s WHERE s.scientific_name = c.scientific_name AND s.lang = c.lang);

-- Copy into taxon_traits for every taxon that exists now; taxa created
-- later are linked by taxa_link_curated_traits_trigger.
SELECT public.link_curated_taxon_traits();

COMMIT;
