/**
 * Built-in merchant categorizer: data tables of brand names and generic keywords per category,
 * matched against a normalized bank description.
 *
 * - Descriptions are normalized first (lowercased, apostrophes dropped, `&` -> `and`, `+` -> `plus`,
 *   letters split from digits, every other symbol becomes a space), so `MCDONALD'S F12345`,
 *   `SQ *SUNRISE CAFE`, `AMZN Mktp US*AB12C` and `PG&E WEBRECURRING` all match on whole words.
 * - Terms are written naturally and normalized the same way. `#` stands for a run of digits
 *   (`united #` matches `UNITED 0162345678` but not `UNITED WAY`); a trailing `*` matches any word
 *   ending (`orthodont*` matches `ORTHODONTICS`).
 * - Brand terms always beat generic keywords. Within a tier the longest matching term wins, so
 *   `uber eats` beats `uber`, `amazon prime` beats `amazon`, and `costco gas` beats `costco`.
 *
 * To teach the categorizer a merchant, add it to the right category below, then bump
 * CATEGORY_RULES_VERSION in store.ts and run `node scripts/categorizer/eval.mjs`.
 */

type TermTable = ReadonlyArray<readonly [category: string, terms: readonly string[]]>;

/** National and regional brands. Order only breaks ties between equally long matches. */
const BRAND_TERMS: TermTable = [
  [
    'Insurance',
    [
      'esurance', 'geico', 'progressive ins*', 'progressive leaders', 'progressive insurance', 'progressive',
      'state farm', 'allstate', 'liberty mutual', 'farmers insurance', 'farmers ins', 'usaa p&c', 'usaa insurance',
      'nationwide', 'travelers', 'lemonade ins*', 'root insurance', 'metlife', 'prudential', 'northwestern mutual',
      'new york life', 'mass mutual', 'massmutual', 'aflac', 'the hartford', 'hartford ins*', 'mercury insurance',
      'aaa insurance', 'aaa ins', 'safeco', 'erie insurance', 'american family ins*', 'amica',
      'kemper', 'the general ins*', 'hippo insurance', 'policygenius', 'ladder life', 'haven life', 'blue cross', 'blue shield',
      'bcbs', 'anthem', 'aetna', 'cigna', 'humana', 'unitedhealthcare', 'united healthcare', 'uhc', 'oscar health',
      'ambetter', 'delta dental', 'vsp vision', 'guardian life', 'transamerica', 'john hancock', 'lincoln financial',
      'banner life', 'pet insurance', 'trupanion', 'healthy paws', 'embrace pet', 'assurant', 'asurion',
      'statefarm', 'geico com',
    ],
  ],
  [
    'Dining',
    [
      'mcdonalds', 'mc donalds', 'mcdonald', 'burger king', 'wendys', 'taco bell', 'chick fil a', 'chickfila',
      'subway', 'chipotle', 'panera', 'dominos', 'pizza hut', 'papa johns', 'papa murphys', 'little caesars', 'kfc',
      'popeyes', 'sonic drive*', 'jack in the box', 'in n out', 'five guys', 'shake shack', 'arbys', 'dairy queen',
      'panda express', 'wingstop', 'raising canes', 'whataburger', 'culvers', 'jersey mikes', 'jimmy johns',
      'firehouse subs', 'qdoba', 'moes southwest', 'del taco', 'el pollo loco', 'carls jr', 'hardees', 'white castle',
      'checkers', 'rallys', 'bojangles', 'zaxbys', 'church s chicken', 'churchs chicken', 'el pollo', 'noodles and co*',
      'olive garden', 'applebees', 'chilis', 'cheesecake factory', 'texas roadhouse', 'outback', 'longhorn steak*',
      'red lobster', 'red robin', 'ihop', 'dennys', 'waffle house', 'cracker barrel', 'buffalo wild wings', 'bww',
      'tgi fridays', 'ruby tuesday', 'bob evans', 'perkins', 'golden corral', 'hooters', 'bjs restaurant*',
      'pf changs', 'p f changs', 'ruths chris', 'mortons', 'capital grille', 'benihana', 'maggianos', 'carrabbas',
      'bonefish', 'first watch', 'cava', 'sweetgreen', 'potbelly', 'mod pizza', 'blaze pizza', 'marcos pizza',
      'portillos', 'steak n shake', 'freddys', 'smashburger', 'habit burger', 'the habit', 'chuys', 'torchys',
      'starbucks', 'dunkin', 'dutch bros', 'peets', 'tim hortons', 'krispy kreme', 'caribou coffee', 'blue bottle',
      'philz', 'coffee bean', 'scooters coffee', 'biggby', 'tropical smoothie', 'smoothie king', 'jamba',
      'cinnabon', 'auntie annes', 'baskin robbins', 'cold stone', 'dairy queen', 'insomnia cookies', 'crumbl',
      'nothing bundt', 'einstein bros', 'panera bread', 'pret a manger', 'le pain quotidien', 'kung fu tea',
      'happy lemon', 'gong cha', 'sharetea', 'doordash', 'uber eats', 'ubereats', 'grubhub', 'postmates',
      'caviar', 'seamless', 'ezcater', 'chowNow', 'slice pizza', 'toast tab',
    ],
  ],
  [
    'Groceries',
    [
      'whole foods', 'wholefds', 'lowes foods', 'trader joes', 'kroger', 'safeway', 'publix', 'aldi', 'wegmans', 'heb', 'h e b',
      'sprouts', 'costco', 'costco whse', 'sams club', 'samsclub', 'bjs wholesale', 'albertsons', 'vons', 'ralphs',
      'fred meyer', 'food lion', 'giant eagle', 'giant food', 'stop and shop', 'shoprite', 'hy vee', 'hyvee', 'meijer',
      'winco', 'smiths food', 'harris teeter', 'food 4 less', 'foodmaxx', 'piggly wiggly', 'winn dixie', 'lidl',
      'fresh market', 'the fresh market', '99 ranch', 'h mart', 'hmart', 'instacart', 'amazon fresh', 'amzn fresh',
      'acme markets', 'acme market', 'jewel osco', 'market basket', 'king soopers', 'frys food', 'dillons',
      'save mart', 'lucky supermarket', 'raleys', 'stater bros', 'grocery outlet', 'smart and final', 'food city',
      'ingles', 'hannaford', 'price chopper', 'tops markets', 'weis markets', 'schnucks', 'dierbergs', 'brookshire',
      'el super', 'vallarta', 'cardenas', 'northgate market', 'natural grocers', 'earth fare', 'fairway market',
      'gelsons', 'bristol farms', 'new seasons', 'pcc market', 'mariano s', 'marianos', 'food bazaar', 'key food',
      'save a lot', 'food depot', 'weee', 'thrive market', 'misfits market', 'imperfect foods', 'hellofresh',
      'hello fresh', 'blue apron', 'home chef', 'factor 75', 'freshdirect', 'shipt', 'walmart grocery',
      'target grocery', 'kroger delivery',
    ],
  ],
  [
    'Gas & Fuel',
    [
      'shell', 'chevron', 'exxon', 'exxonmobil', 'mobil', 'bp', 'arco', 'ampm', 'am pm', 'sunoco', 'citgo',
      'marathon petro*', 'speedway', 'circle k', 'wawa', 'sheetz', 'quiktrip', 'qt #', 'racetrac', 'raceway',
      'valero', 'phillips 66', '76 fuel', 'conoco', 'casey s', 'caseys', 'murphy usa', 'murphy express', 'murphy oil',
      'costco gas', 'costco fuel', 'sams club fuel', 'sams fuel', 'bjs fuel', 'kroger fuel', 'safeway fuel',
      'walmart fuel', 'meijer gas', 'hy vee gas', 'giant eagle getgo', 'getgo', 'kwik trip', 'kwik star',
      'kwik fill', 'loves travel', 'loves country', 'pilot #', 'pilot travel', 'pilot flying j', 'flying j', 'buc ees', 'bucees', 'thorntons',
      'holiday station*', 'cenex', 'sinclair', 'gulf oil', 'texaco', 'hess express', 'hess station*', 'maverik', 'stewarts shop*',
      'rutters', 'royal farms', 'quick chek', 'kum and go', 'love s', 'tesla supercharger', 'supercharger',
      'chargepoint', 'electrify america', 'evgo', 'blink charging', 'ev charging', 'ev connect', 'volta charging',
      'shell recharge',
    ],
  ],
  [
    'Transportation',
    [
      'uber', 'lyft', 'waymo', 'via transportation', 'parkmobile', 'park mobile', 'spothero', 'laz parking',
      'paybyphone', 'passport parking', 'premium parking', 'ace parking', 'impark', 'e zpass', 'ezpass',
      'fastrak', 'sunpass', 'txtag', 'ntta', 'peach pass', 'i pass', 'ipass', 'pikepass', 'good to go', 'bart',
      'clipper', 'mta', 'nyct', 'mbta', 'wmata', 'smartrip', 'metra', 'septa', 'cta ventra', 'ventra', 'caltrain',
      'nj transit', 'njt', 'lirr', 'metro north', 'marta', 'trimet', 'king county metro', 'orca card', 'tap la',
      'amtrak', 'greyhound', 'megabus', 'jiffy lube', 'valvoline', 'discount tire', 'autozone', 'oreilly auto',
      'o reilly auto', 'advance auto', 'pep boys', 'firestone', 'goodyear', 'midas', 'meineke', 'mavis',
      'big o tires', 'les schwab', 'take 5 oil', 'christian brothers auto', 'napa auto', 'carmax', 'mister car wash',
      'tommys express', 'quick quack', 'lime ride', 'lime scooter', 'bird ride', 'citi bike', 'divvy', 'revel transit', 'zipcar', 'getaround',
      'dmv', 'state dmv',
    ],
  ],
  [
    'Travel',
    [
      'delta air', 'delta air #', 'delta #', 'united airlines', 'united #', 'american air', 'american air #',
      'american airlines', 'aa com', 'southwest', 'southwes #', 'alaska air', 'alaska airlines', 'jetblue',
      'spirit airl*', 'frontier airlines', 'frontier air', 'hawaiian air*', 'allegiant', 'sun country', 'breeze airways',
      'air canada', 'westjet', 'british awys', 'british airways', 'lufthansa', 'air france', 'klm', 'emirates',
      'qatar airways', 'aer lingus', 'iberia', 'virgin atlantic', 'aeromexico', 'volaris', 'ryanair', 'easyjet',
      'airbnb', 'vrbo', 'homeaway', 'marriott', 'courtyard', 'residence inn', 'fairfield inn', 'springhill suites',
      'sheraton', 'westin', 'w hotel*', 'ritz carlton', 'hilton', 'hampton inn', 'doubletree', 'embassy suites',
      'homewood suites', 'hyatt', 'holiday inn', 'ihg', 'crowne plaza', 'intercontinental', 'kimpton',
      'best western', 'la quinta', 'motel 6', 'super 8', 'days inn', 'red roof', 'comfort inn', 'quality inn',
      'choice hotels', 'wyndham', 'four seasons', 'omni hotel*', 'loews hotel*', 'extended stay', 'expedia',
      'hotels com', 'booking com', 'priceline', 'kayak', 'orbitz', 'travelocity', 'hopper', 'agoda', 'trip com',
      'hotwire', 'hertz', 'enterprise rent a car', 'enterprise rent', 'avis', 'national car', 'budget rent a car',
      'budget car', 'alamo', 'sixt', 'thrifty', 'dollar rent a car', 'turo', 'tsa precheck', 'clear membership',
      'clear me', 'global entry', 'royal caribbean', 'carnival cruise', 'norwegian cruise', 'princess cruise*',
      'celebrity cruise*', 'disney cruise', 'viator', 'getyourguide', 'priority pass',
    ],
  ],
  [
    'Subscriptions',
    [
      'netflix', 'spotify', 'hulu', 'disney plus', 'disneyplus', 'apple com bill', 'icloud', 'apple music',
      'apple tv', 'apple one', 'apple arcade', 'youtube premium', 'youtube tv', 'youtubetv', 'youtube music',
      'google one', 'google storage', 'amazon prime', 'amzn prime', 'prime video', 'kindle unlimited',
      'hbo max', 'hbo', 'max com', 'peacock', 'paramount plus', 'showtime', 'starz', 'espn plus', 'sling tv',
      'sling com', 'fubo', 'philo', 'crunchyroll', 'funimation', 'mubi', 'britbox', 'acorn tv', 'siriusxm',
      'sirius xm', 'pandora', 'tidal', 'audible', 'scribd', 'nytimes', 'ny times', 'new york times', 'wsj',
      'washington post', 'the athletic', 'substack', 'medium com', 'economist', 'patreon', 'openai', 'chatgpt',
      'anthropic', 'claude ai', 'claude', 'perplexity', 'midjourney', 'github', 'grammarly', 'notion so', 'notion labs', 'evernote',
      'dropbox', 'adobe', 'microsoft 365', 'microsoft', 'msft', 'office 365', 'xbox game pass', 'xbox live',
      'playstation plus', 'nintendo switch online', 'ea play', 'ubisoft plus', '1password', 'lastpass',
      'bitwarden', 'nordvpn', 'expressvpn', 'surfshark', 'norton', 'mcafee', 'duolingo', 'calm com', 'headspace',
      'noom', 'strava', 'myfitnesspal', 'canva', 'zoom us', 'zoom video', 'slack tech*', 'slack com', 'linkedin premium', 'squarespace',
      'wix com', 'godaddy', 'starlink', 'ring protect', 'ring com', 'simplisafe', 'adt security', 'dollar shave',
      'chewy autoship', 'uber one', 'dashpass', 'instacart plus', 'walmart plus', 'amazon music', 'amazon kids', 'masterclass', 'skillshare', 'coursera', 'babbel',
      'ancestry', 'match com', 'tinder', 'bumble', 'hinge',
    ],
  ],
  [
    'Telecom',
    [
      'verizon', 'vzwrlss', 'vzw', 'at&t', 'att', 'att bill', 't mobile', 'tmobile', 'sprint', 'comcast', 'xfinity',
      'spectrum', 'charter comm*', 'cox comm*', 'cox cable', 'optimum', 'cablevision', 'altice', 'frontier comm*',
      'centurylink', 'lumen tech*', 'windstream', 'mediacom', 'wow internet', 'rcn', 'astound', 'ziply', 'google fi',
      'google fiber', 'mint mobile', 'visible', 'cricket wireless', 'boost mobile', 'metro by t mobile',
      'metropcs', 'us cellular', 'consumer cellular', 'straight talk', 'tracfone', 'total wireless',
      'us mobile', 'ting mobile', 'ting internet', 'xfinity mobile', 'spectrum mobile', 'sonic fiber', 'sonic net', 'directv', 'dish network',
      'dish com', 'hughesnet', 'viasat', 'earthlink', 'vonage', 'ooma',
    ],
  ],
  [
    'Utilities',
    [
      'pg and e', 'pgande', 'pge', 'coned', 'con ed', 'con edison', 'duke energy', 'dominion energy', 'fpl',
      'florida power', 'georgia power', 'alabama power', 'mississippi power', 'southern california edison',
      'socal edison', 'sce', 'sdg and e', 'sdge', 'xcel energy', 'entergy', 'dte energy', 'consumers energy',
      'national grid', 'pse and g', 'pseg', 'eversource', 'aep', 'comed', 'peco', 'centerpoint', 'nicor',
      'socalgas', 'so cal gas', 'piedmont natural gas', 'atmos energy', 'spire energy', 'columbia gas',
      'washington gas', 'pepco', 'bge', 'ameren', 'evergy', 'ppl electric', 'oncor', 'txu energy',
      'reliant energy', 'direct energy', 'green mountain energy', 'puget sound energy', 'pse', 'smud', 'ladwp',
      'avista', 'idaho power', 'rocky mountain power', 'pacific power', 'portland general', 'nv energy',
      'aps electric', 'srp', 'southwest gas', 'firstenergy', 'jcp and l', 'met ed', 'penelec', 'appalachian power',
      'tampa electric', 'teco', 'duquesne light', 'liberty utilities', 'american water', 'aqua america',
      'essential utilities', 'waste management', 'wm ezpay', 'republic services', 'waste connections',
      'rumpke', 'recology', 'sunrun', 'sunpower',
    ],
  ],
  [
    'Health & Fitness',
    [
      'cvs', 'walgreens', 'rite aid', 'duane reade', 'walmart pharmacy', 'costco pharmacy', 'kroger pharmacy',
      'kaiser', 'kaiser permanente', 'one medical', 'zocdoc', 'goodrx', 'capsule pharmacy', 'alto pharmacy',
      'amazon pharmacy', 'hims', 'hers', 'roman health', 'nurx', 'teladoc', 'mdlive', 'quest diagnostics',
      'labcorp', 'minuteclinic', 'carbon health', 'citymd', 'concentra', 'aspen dental', 'western dental',
      'smile direct', 'invisalign', 'warby parker', 'lenscrafters', 'visionworks', 'vision works', 'americas best',
      'pearle vision', 'planet fitness', 'planet fit', 'la fitness', '24 hour fitness', 'anytime fitness',
      'life time fitness', 'lifetime fitness', 'equinox', 'orangetheory', 'crunch fitness', 'golds gym', 'ymca',
      'ywca', 'peloton', 'classpass', 'soulcycle', 'barrys', 'f45', 'pure barre', 'corepower', 'core power yoga',
      'club pilates', 'blink fitness', 'eos fitness', 'snap fitness', 'youfit', 'crossfit', 'mindbody', 'whoop',
      'oura', 'gnc', 'vitamin shoppe', 'spectrum health',
    ],
  ],
  [
    'Shopping',
    [
      'amazon', 'amzn', 'amazon com', 'amazon mktplace', 'amzn mktp', 'target', 'walmart', 'wal mart',
      'wm supercenter', 'walmart com', 'best buy', 'bestbuy', 'apple store', 'apple com us', 'home depot',
      'homedepot', 'lowes', 'ikea', 'rei', 'nordstrom', 'nordstrom rack', 'macys', 'kohls', 'tj maxx', 'tjmaxx',
      'marshalls', 'homegoods', 'home goods', 'ross stores', 'ross dress', 'burlington', 'old navy', 'gap',
      'banana republic', 'athleta', 'h and m', 'zara', 'uniqlo', 'forever 21', 'nike', 'adidas', 'lululemon',
      'under armour', 'foot locker', 'dsw', 'famous footwear', 'skechers', 'etsy', 'ebay', 'shein', 'temu',
      'aliexpress', 'wish com', 'wayfair', 'overstock', 'chewy', 'petco', 'petsmart', 'sephora', 'ulta',
      'bed bath', 'dollar tree', 'dollar general', 'family dollar', 'five below', 'big lots', 'michaels stores', 'michaels store', 'michaels #', 'michaels com',
      'joann', 'hobby lobby', 'rent the runway', 'barnes and noble', 'books a million', 'staples', 'office depot', 'officemax',
      'gamestop', 'dicks sporting', 'academy sports', 'bass pro', 'cabelas', 'ace hardware', 'true value',
      'menards', 'harbor freight', 'tractor supply', 'bath and body works', 'victorias secret', 'williams sonoma',
      'pottery barn', 'west elm', 'crate and barrel', 'cb2', 'restoration hardware', 'pier 1', 'kirklands',
      'costco com', 'shopify', 'paypal ebay', 'walgreens com', 'anthropologie', 'urban outfitters',
      'free people', 'j crew', 'jcrew', 'madewell', 'abercrombie', 'american eagle', 'hollister', 'express store', 'express com',
      'loft store', 'ann taylor', 'talbots', 'chicos', 'jcpenney', 'jc penney', 'dillards', 'belk', 'saks',
      'neiman marcus', 'bloomingdales', 'tory burch', 'coach store', 'coach outlet', 'kate spade', 'michael kors', 'pandora jewelry',
      'kay jewelers', 'zales', 'jared jewel*', 'apple', 'samsung', 'dell', 'newegg', 'b and h photo', 'bhphotovideo', 'micro center',
      'costco online', 'sams club com', 'qvc', 'hsn', 'zappos', 'nordstromrack', 'poshmark', 'mercari',
      'depop', 'thredup', 'stitch fix', 'warby', 'container store', 'at home', 'hallmark', 'party city',
      'spirit halloween', 'carters', 'childrens place', 'buy buy baby', 'toys r us', 'lego', 'build a bear',
      'guitar center', 'sweetwater', 'total wine', 'bevmo', 'abc fine wine', 'specs wine*', 'blick', 'jo ann',
    ],
  ],
  [
    'Entertainment',
    [
      'amc', 'regal', 'cinemark', 'alamo drafthouse', 'harkins', 'marcus theatres', 'fandango', 'atom tickets',
      'ticketmaster', 'live nation', 'stubhub', 'seatgeek', 'vivid seats', 'eventbrite', 'axs', 'tixr',
      'dice fm', 'steamgames', 'steampowered', 'steam purchase', 'steam games', 'valve corp', 'playstation',
      'playstation network', 'psn', 'sony interactive', 'nintendo', 'xbox', 'epic games', 'riot games',
      'blizzard', 'roblox', 'twitch', 'itch io', 'humble bundle', 'dave and busters', 'topgolf', 'bowlero',
      'main event', 'round1', 'chuck e cheese', 'six flags', 'cedar point', 'knotts', 'disneyland',
      'walt disney world', 'disney world', 'universal studios', 'universal orlando', 'seaworld', 'legoland',
      'busch gardens', 'great wolf lodge', 'sky zone', 'urban air', 'escape room', 'puttshack', 'drive shack',
    ],
  ],
  [
    'Housing',
    [
      'rocket mortgage', 'quicken loans', 'mr cooper', 'pennymac', 'loancare', 'newrez', 'shellpoint',
      'freedom mortgage', 'lakeview loan', 'nationstar', 'cenlar', 'dovenmuehle', 'ocwen', 'phh mortgage',
      'roundpoint', 'home point', 'appfolio', 'bilt rent', 'rentcafe', 'yardi', 'buildium', 'avail rent',
      'zillow rent*', 'apartments com', 'invitation homes', 'progress residential', 'greystar', 'equity residential',
      'avalonbay', 'camden property', 'maa apartments', 'essex property',
    ],
  ],
  [
    // Known merchants with no matching built-in category: listed so generic keywords
    // (e.g. `store` in `THE UPS STORE`) don't pull them into the wrong category.
    'Other',
    [
      'ups store', 'the ups store', 'usps', 'fedex', 'great clips', 'supercuts', 'sport clips', 'fantastic sams',
      'drybar', 'european wax', 'h and r block', 'atm withdrawal', 'atm', 'kindercare', 'bright horizons',
      'goddard school', 'gofundme', 'red cross', 'united way', 'salvation army', 'goodwill donation',
    ],
  ],
  [
    'Loan Payment',
    [
      'toyota financial', 'toyota fin*', 'toyota motor credit', 'tmcc', 'honda financial', 'honda fin*',
      'american honda', 'ford credit', 'ford motor credit', 'ally auto', 'ally payment', 'gm financial',
      'nissan motor acceptance', 'nissan fin*', 'hyundai motor fin*', 'hyundai capital', 'kia motors fin*',
      'kia finance', 'bmw financial', 'mercedes benz fin*', 'vw credit', 'subaru motors fin*', 'tesla finance',
      'santander consumer', 'westlake financial', 'credit acceptance', 'carvana', 'navient', 'nelnet', 'mohela',
      'great lakes ed*', 'great lakes loan*', 'fedloan', 'aidvantage', 'edfinancial', 'dept education', 'dept of education', 'us dept ed',
      'sallie mae', 'earnest loan*', 'commonbond', 'laurel road', 'sofi loan', 'sofi lending', 'lendingclub',
      'lending club', 'upstart', 'prosper loan*', 'prosper funding', 'best egg', 'avant loan*', 'avant llc', 'lightstream', 'marcus loan', 'oportun',
      'onemain', 'one main fin*', 'regional finance', 'mariner finance', 'affirm', 'klarna', 'afterpay', 'sezzle',
      'zip co', 'quadpay', 'uplift',
    ],
  ],
];

/** Generic words that describe a kind of business. Only consulted when no brand matched. */
const KEYWORD_TERMS: TermTable = [
  [
    'Insurance',
    [
      'insurance', 'insur*', 'ins prem*', 'ins pmt', 'ins payment', 'ins co', 'ins auto', 'auto ins', 'home ins',
      'life ins', 'health ins', 'ins premium', 'premium ins', 'assurance', 'underwriters', 'mutual ins*',
      'casualty', 'indemnity', 'policy premium',
    ],
  ],
  [
    'Dining',
    [
      'restaurant*', 'cafe', 'caffe', 'cafeteria', 'coffee', 'espresso', 'roasters', 'bistro', 'grill', 'grille',
      'pizza', 'pizzeria', 'sushi', 'burger*', 'taco*', 'taqueria', 'diner', 'bakery', 'bake shop', 'bbq',
      'barbecue', 'smokehouse', 'brewing', 'brewery', 'brewpub', 'brew pub', 'pub', 'tavern', 'saloon',
      'bar and grill', 'wine bar', 'cocktail*', 'kitchen', 'wok', 'pho', 'ramen', 'noodle*', 'deli',
      'delicatessen', 'bagel*', 'donut*', 'doughnut*', 'ice cream', 'creamery', 'gelato', 'froyo', 'frozen yogurt',
      'boba', 'tea house', 'teahouse', 'bubble tea', 'steakhouse', 'steak house', 'chophouse', 'wings', 'eatery',
      'cantina', 'trattoria', 'osteria', 'ristorante', 'brasserie', 'udon', 'dumpling*', 'thai', 'curry',
      'kabob', 'kebab', 'gyro*', 'falafel', 'shawarma', 'food truck', 'seafood', 'oyster*', 'crab', 'cuisine',
      'sandwich*', 'juice bar', 'smoothie*', 'dessert*', 'creperie', 'izakaya', 'bento', 'poke', 'pasta',
      'burrito*', 'cocina', 'tst', 'toast', 'dining', 'catering', 'chicken', 'hot pot', 'dim sum', 'canteen',
      'chophouse', 'biergarten', 'beer garden', 'taproom', 'cidery', 'winery', 'patisserie', 'cupcake*',
      'cookies', 'pancake*', 'waffle*', 'breakfast', 'brunch', 'cafe and', 'espresso bar', 'roastery',
      'snack bar', 'concession*', 'taphouse', 'tap house', 'chinese', 'japanese', 'mexican', 'italian', 'indian', 'korean', 'vietnamese', 'mediterranean', 'greek', 'cuban', 'peruvian', 'ethiopian', 'hibachi', 'teriyaki', 'tapas', 'antojitos', 'pupusa*', 'empanada*', 'hot dog*', 'fried chicken', 'chicken wings', 'mexican grill', 'kitchen and bar', 'fast food', 'drive thru', 'drive in',
    ],
  ],
  [
    'Groceries',
    [
      'grocery', 'groceries', 'grocer*', 'supermarket*', 'super market', 'farmers market', 'food market', 'supermercado', 'super mercado', 'mini market', 'minimarket',
      'food mart', 'fresh market', 'mercado', 'carniceria', 'butcher', 'meat market', 'produce', 'fish market',
      'asian market', 'international market', 'food co op', 'co op market', 'natural foods', 'health foods',
      'foods market', 'food store', 'food stores', 'market place', 'organic market', 'halal market',
    ],
  ],
  [
    'Gas & Fuel',
    [
      'gas station', 'fuel', 'fuels', 'gasoline', 'petro', 'petroleum', 'oil co', 'service station',
      'filling station', 'gas and go', 'gas n go', 'gas mart', 'gas #', 'ev charge*', 'ev charging',
      'charging station', 'truck stop', 'travel center', 'travel plaza', 'propane', 'diesel',
    ],
  ],
  [
    'Transportation',
    [
      'parking', 'garage parking', 'park and ride', 'parking meter', 'toll', 'tolls', 'tollway', 'turnpike', 'expressway',
      'transit', 'metro', 'subway fare', 'bus fare', 'railway', 'ferry', 'taxi', 'taxicab', 'rideshare',
      'car wash', 'carwash', 'auto repair', 'auto service', 'auto parts', 'auto body', 'collision', 'tire',
      'tires', 'oil change', 'lube', 'smog', 'emissions', 'mechanic', 'transmission', 'muffler', 'brake*',
      'towing', 'tow service', 'vehicle reg*', 'motor vehicle*', 'scooter', 'bike share',
      'auto spa', 'detailing',
    ],
  ],
  [
    'Travel',
    [
      'hotel*', 'motel*', 'inn', 'suites', 'resort', 'lodge', 'lodging', 'hostel', 'airline*', 'airways',
      'air lines', 'airport', 'flight*', 'airfare', 'car rental', 'rental car', 'rent a car', 'cruise*',
      'vacation*', 'travel agency', 'tours', 'baggage', 'bag fee', 'inflight', 'in flight', 'duty free',
      'bed and breakfast', 'timeshare',
    ],
  ],
  [
    'Subscriptions',
    ['subscription*', 'subscr*', 'subscrip*', 'membership fee', 'monthly membership', 'annual membership', 'streaming', 'premium membership'],
  ],
  [
    'Telecom',
    [
      'wireless', 'cellular', 'cell phone', 'phone bill', 'internet', 'broadband', 'fiber', 'cable',
      'cable tv', 'telecom', 'telephone', 'communications', 'satellite tv',
    ],
  ],
  [
    'Utilities',
    [
      'electric', 'electricity', 'power co', 'power company', 'light and power', 'power and light', 'energy',
      'natural gas', 'gas co', 'gas company', 'gas and electric', 'gas utility', 'water', 'water util*',
      'water dept', 'water district', 'water bill', 'sewer', 'sewage', 'wastewater', 'trash', 'garbage',
      'refuse', 'waste', 'recycling', 'sanitation', 'utilities', 'utility', 'public utilit*', 'municipal util*',
      'solar',
    ],
  ],
  [
    'Health & Fitness',
    [
      'pharmacy', 'pharmacies', 'drug store', 'drugstore', 'rx', 'apothecary', 'gym', 'gyms', 'fitness',
      'yoga', 'pilates', 'barre', 'cycling studio', 'martial arts', 'jiu jitsu', 'karate', 'boxing', 'climbing gym',
      'bouldering', 'athletic club', 'health club', 'swim club', 'dental', 'dentist*', 'dds', 'dmd',
      'orthodont*', 'periodont*', 'endodont*', 'oral surgery', 'medical', 'medicine', 'clinic', 'hospital',
      'health system', 'healthcare', 'health care', 'physician*', 'doctor*', 'md pa', 'pediatric*',
      'dermatolog*', 'chiropract*', 'physical therapy', 'physiotherapy', 'optometr*', 'ophthalm*',
      'optical', 'eye care', 'eyecare', 'vision center', 'urgent care', 'emergency', 'radiology', 'imaging',
      'laboratory', 'lab services', 'diagnostic*', 'counseling', 'therapy', 'therapist', 'psychiatr*',
      'psycholog*', 'behavioral health', 'mental health', 'wellness', 'acupuncture', 'massage therapy',
      'podiatr*', 'cardiolog*', 'obgyn', 'ob gyn', 'surgery', 'surgical', 'orthopedic*', 'urology', 'audiolog*',
      'hearing aid*', 'patient pay*', 'patient portal', 'veterinar*', 'vet clinic', 'animal hospital', 'nutrition', 'supplements',
    ],
  ],
  [
    'Shopping',
    [
      'store', 'stores', 'shop', 'boutique', 'outlet', 'mall', 'hardware', 'furniture', 'mattress', 'jewelry',
      'jewelers', 'books', 'bookstore', 'bookshop', 'shoes', 'footwear', 'apparel', 'clothing', 'fashion',
      'pet supply', 'pet supplies', 'pet store', 'florist', 'flowers', 'gift shop', 'gifts', 'department store',
      'electronics', 'home improvement', 'home decor', 'garden center', 'nursery', 'toys', 'hobby', 'craft*',
      'sporting goods', 'cosmetics', 'beauty supply', 'optics', 'thrift', 'antique*', 'marketplace', 'mktp',
      'merchandise', 'supply co', 'emporium', 'liquor', 'wine shop', 'spirits', 'cannabis', 'dispensary',
      'tobacco', 'vape', 'smoke shop', 'online store', 'retail',
    ],
  ],
  [
    'Entertainment',
    [
      'cinema*', 'theater*', 'theatre*', 'movie*', 'film', 'concert*', 'museum', 'zoo', 'aquarium', 'bowling',
      'arcade', 'golf', 'golf course', 'golf club', 'driving range', 'mini golf', 'karaoke', 'escape room', 'trampoline', 'theme park', 'amusement',
      'water park', 'ski', 'ski resort', 'lift ticket*', 'tickets', 'ticket', 'box office', 'symphony', 'opera',
      'ballet', 'comedy club', 'nightclub', 'night club', 'lounge', 'casino', 'lottery', 'billiards', 'pool hall',
      'laser tag', 'go kart*', 'paintball', 'skating', 'ice rink', 'stadium', 'arena', 'ballpark',
      'speedway park', 'fairgrounds', 'festival', 'exhibit*', 'gallery', 'planetarium', 'botanical garden*',
      'games', 'gaming', 'video game*',
    ],
  ],
  [
    'Housing',
    [
      'rent', 'rental payment', 'mortgage', 'mtg', 'home mtg', 'home loan', 'hoa', 'hoa dues', 'homeowners assoc*',
      'home owners assoc*', 'condo assoc*', 'condominium*', 'apartment*', 'apts', 'property mgmt',
      'property management', 'property tax', 'realty', 'real estate', 'landlord', 'leasing office',
      'tenant', 'escrow', 'storage unit', 'self storage', 'public storage', 'extra space storage', 'cubesmart',
      'pest control', 'lawn care', 'landscaping', 'plumbing', 'plumber', 'hvac', 'roofing', 'handyman',
      'home warranty', 'locksmith', 'housekeeping', 'cleaning service', 'maid',
    ],
  ],
  [
    'Loan Payment',
    [
      'auto loan', 'car loan', 'student loan', 'student ln', 'loan payment', 'loan pmt', 'loan pymt', 'loan',
      'loans', 'car payment', 'auto finance', 'auto fin', 'motor credit', 'consumer finance', 'installment',
      'personal loan', 'heloc', 'line of credit', 'loc payment', 'lending',
    ],
  ],
];

// ---------------------------------------------------------------------------
// Normalization & matching
// ---------------------------------------------------------------------------

/**
 * Turns a raw bank description into lowercase, space-separated words with single spaces and a
 * leading and trailing space (so whole-word matching is a substring check on ` word `).
 */
export function normalizeDescription(raw: string): string {
  const words = raw
    .toLowerCase()
    .replace(/['‘’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .replace(/([a-z])(?=\d)/g, '$1 ')
    .replace(/(\d)(?=[a-z])/g, '$1 ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return words ? ` ${words} ` : ' ';
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termToPattern(term: string): string {
  return term
    .trim()
    .split(/\s+/)
    .map((tok) => {
      if (tok === '#') return '\\d+';
      const wildcard = tok.endsWith('*');
      const words = normalizeDescription(wildcard ? tok.slice(0, -1) : tok).trim();
      if (!words) return '';
      return escapeRegex(words) + (wildcard ? '[a-z]*' : '');
    })
    .filter(Boolean)
    .join(' ');
}

interface CompiledTier {
  category: string;
  regex: RegExp;
}

function compileTier(table: TermTable): CompiledTier[] {
  return table.map(([category, terms]) => {
    const patterns = [...new Set(terms.map(termToPattern).filter(Boolean))];
    // Longest first so the regex alternation prefers the most specific term at each position.
    patterns.sort((a, b) => b.length - a.length);
    return { category, regex: new RegExp(`(?<= )(?:${patterns.join('|')})(?= )`, 'g') };
  });
}

const BRAND_TIER = compileTier(BRAND_TERMS);
const TOAST_PREFIX = / tst (?=[a-z0-9])/;
const KEYWORD_TIER = compileTier(KEYWORD_TERMS);

export interface CategoryMatch {
  category: string;
  /** The words that matched, as normalized text. */
  term: string;
  tier: 'brand' | 'keyword';
}

function bestMatch(tier: CompiledTier[], text: string, tierName: CategoryMatch['tier']): CategoryMatch | null {
  let best: CategoryMatch | null = null;
  for (const { category, regex } of tier) {
    regex.lastIndex = 0;
    for (const m of text.matchAll(regex)) {
      if (!best || m[0].length > best.term.length) best = { category, term: m[0], tier: tierName };
    }
  }
  return best;
}

/**
 * Finds the best brand or keyword match for a description (already normalized or raw).
 * Returns null when nothing in the tables matches.
 */
export function matchCategoryTerms(description: string): CategoryMatch | null {
  const text = description.startsWith(' ') && description.endsWith(' ') ? description : normalizeDescription(description);
  // `TST*` (as its own word) is Toast's card descriptor prefix: the merchant is a restaurant, whatever words
  // follow (`TST* SHELL BEACH CAFE` is not a Shell station).
  if (TOAST_PREFIX.test(text)) return { category: 'Dining', term: 'tst', tier: 'brand' };
  return bestMatch(BRAND_TIER, text, 'brand') ?? bestMatch(KEYWORD_TIER, text, 'keyword');
}
