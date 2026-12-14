# Codex brief: BEC food drawings (free, on the ChatGPT plan)

Paste everything below the line into Codex, run from `~/Projects/baconeggcheese`.
The owner reviews every drawing. Claude checks and publishes the approved ones;
nothing here touches Supabase, production or Git.

Ranking: NYC DOHMH restaurant inspection results (dataset `43nn-pn8j`), distinct
restaurants per cuisine on 13 December 2026, matched to the 46 catalog foods that
have no drawing yet. Foods the data cannot rank (bodega and cart staples) sit
after the top 16. Work top to bottom so the most popular foods are done first if
the plan's image limits stop you.

---

You are drawing food illustrations for BEC, a New York food-spot iPhone app.
Use your image generation tool. Do not edit, delete, commit or push any file
except the PNGs you create under `art-drafts/codex/`.

## Style references (attach all four to every generation)

- `Assets/dumplings-loose.png` (the main reference; match it most closely)
- `Assets/bagel.png`
- `Assets/bec.png`
- `Assets/pizza.png`

Use them for STYLE ONLY. Never copy their food, toppings or composition into
another dish.

## Style (the app's own art direction, word for word)

Draw the food in the same hand as the four references, especially the first
(dumplings). Use them for style only. A fast, awkward little New York deli
menu sketch. Simple, few details. Crooked broken dark brown pen lines with
uneven weight. Big splotches and skips of broad flat marker or dry crayon,
some outside the ink. Leave wide opaque creamy paper-white areas inside
the food. Lopsided, appetizing proportions. Avoid fine details, even texture,
smooth shading and vector curves. Two loose graphite swishes just underneath.
No lettering, faces, logos, props, utensils, plates, borders, shadows, white
contour or decorative splatter. Transparent outside the food and underline.

Draw just one spot illustration of the named food. Make the dish unmistakable
with a few identifying details.

## File requirements (the server rejects anything else)

- PNG, exactly 1024 x 1024, RGBA with a real alpha channel (transparent
  background, not white and not a checkerboard).
- Fully transparent outside the food and its underline.
- Centered with a clear transparent margin on all four sides: nothing may touch
  the edge of the canvas.
- The drawing fills a reasonable part of the square (roughly a third to two
  thirds of it), not a tiny dot.
- Save as `art-drafts/codex/<key>.png` using the key below, e.g.
  `art-drafts/codex/ramen.png`. If you make a second option, save it as
  `<key>-2.png`.

## The list, in order

| # | key | draw |
|---|---|---|
| 1 | chinese | egg rolls: two or three golden fried egg rolls, one cut to show the filling |
| 2 | empanada | two crescent-shaped golden empanadas with crimped edges |
| 3 | taco | two soft corn tacos with meat, onion, cilantro and a lime wedge |
| 4 | sushi | a few nigiri and maki pieces (salmon, tuna, a cucumber roll) |
| 5 | ramen | a bowl of tonkotsu ramen: wavy noodles, halved soft egg, chashu, scallions, nori |
| 6 | penne-alla-vodka | a bowl of penne in pink vodka sauce with basil and grated cheese |
| 7 | cheesecake | a slice of New York cheesecake with a graham crust |
| 8 | fried-chicken | a few pieces of crispy craggy fried chicken |
| 9 | jerk-chicken | charred jerk chicken pieces with rice and peas on the side |
| 10 | donut | one glazed donut and one with pink icing and sprinkles |
| 11 | burger | a cheeseburger with lettuce, tomato and a sesame bun |
| 12 | korean | bibimbap: a bowl of rice topped with colorful vegetables, beef and a fried egg |
| 13 | soft-serve | a twisted vanilla soft-serve cone |
| 14 | thai | pad thai: rice noodles with shrimp, peanuts, bean sprouts and a lime wedge |
| 15 | pastrami-on-rye | a tall pastrami sandwich on rye with mustard, cut in half |
| 16 | indian | samosas: three triangular golden samosas with a little chutney |
| 17 | chopped-cheese | a chopped cheese: chopped beef and melted cheese on a hero roll |
| 18 | hot-dog | a New York street hot dog with mustard and onions |
| 19 | black-and-white-cookie | a big black-and-white cookie, half chocolate and half vanilla icing |
| 20 | chicken-over-rice | halal cart chicken over yellow rice with white sauce and hot sauce |
| 21 | mexican | elote: a grilled corn cob with mayo, cotija, chili powder and lime |
| 22 | burrito | a fat foil-wrapped burrito, cut open to show rice, beans and meat |
| 23 | croissant | a flaky butter croissant |
| 24 | cannoli | two cannoli with ricotta filling and chocolate chips |
| 25 | arepa | a split arepa stuffed with shredded beef, black beans and cheese |
| 26 | dim-sum | siu mai: a few open-topped pork and shrimp dumplings |
| 27 | soup-dumplings | xiao long bao: a small cluster of pleated soup dumplings (no spoon, no steamer) |
| 28 | chicken-wings | a pile of glossy buffalo wings |
| 29 | roti | a Trinidadian roti wrap, folded, with curry filling showing |
| 30 | italian-ice | a paper cup of rainbow Italian ice |
| 31 | bubble-tea | a tall bubble tea with dark tapioca pearls and a wide straw |
| 32 | rugelach | three or four rolled rugelach pastries |
| 33 | falafel | falafel balls with one broken open, and a little tahini |
| 34 | shawarma | a shawarma wrap, sliced, with meat, pickles and garlic sauce |
| 35 | biryani | a mound of saffron biryani rice with chicken pieces |
| 36 | dosa | a long crisp folded dosa with a little sambar and chutney |
| 37 | knish | two square potato knishes |
| 38 | matzo-ball-soup | a bowl of clear chicken soup with a big matzo ball, carrots and dill |
| 39 | bialy | a bialy with its onion-filled center |
| 40 | pretzel | a big soft pretzel with coarse salt |
| 41 | lobster-roll | a split-top roll overflowing with lobster meat |
| 42 | gyro | a gyro pita wrap with meat, tomato, onion and tzatziki |
| 43 | pho | a bowl of pho with rice noodles, beef slices, herbs and a lime wedge |
| 44 | banh-mi | a banh mi baguette with pickled carrots, cilantro and jalapeno |
| 45 | pancakes | a short stack of pancakes with butter and syrup |
| 46 | egg-cream | a tall glass of chocolate egg cream with a foamy top |

## When you finish (or hit a limit)

List which keys you saved, which you skipped and why, and any file that is not
1024 x 1024 with a transparent background. Do not try to fix files by editing
other parts of the repository.
