/* Chicago-opoly — static board + card data. Shared by every module.
   Loaded as a plain script in the browser (attaches globalThis.CHI.DATA)
   and via require() in Node tests. */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};

  // Colour groups (keys are stable ids used everywhere).
  var GROUPS = {
    brown:  { name: 'South Side',     color: '#8a5a3c', houseCost: 50,  members: [1, 3] },
    lblue:  { name: 'Northwest Side', color: '#8fd3f4', houseCost: 50,  members: [6, 8, 9] },
    pink:   { name: 'North Shore',    color: '#d94c9c', houseCost: 100, members: [11, 13, 14] },
    orange: { name: 'North Side',     color: '#f08a24', houseCost: 100, members: [16, 18, 19] },
    red:    { name: 'Near North',     color: '#e4002b', houseCost: 150, members: [21, 23, 24] },
    yellow: { name: 'Lakefront',      color: '#f5c518', houseCost: 150, members: [26, 27, 29] },
    green:  { name: 'Downtown',       color: '#1f9d55', houseCost: 200, members: [31, 32, 34] },
    dblue:  { name: 'Gold Coast',     color: '#1d4f91', houseCost: 200, members: [37, 39] },
    rail:   { name: 'Transit',        color: '#3b3b3b', members: [5, 15, 25, 35] },
    util:   { name: 'Utilities',      color: '#6b7a86', members: [12, 28] }
  };

  // type: go | street | chest | chance | tax | rail | util | jail | parking | gotojail
  // rent for streets: [base, 1 house, 2, 3, 4, hotel]
  var SPACES = [
    { i: 0,  type: 'go',      name: 'GO', short: 'GO' },
    { i: 1,  type: 'street',  name: 'Little Village', short: 'Little Village', group: 'brown', price: 60,  rent: [2, 10, 30, 90, 160, 250] },
    { i: 2,  type: 'chest',   name: 'Community Chest', short: 'Community Chest' },
    { i: 3,  type: 'street',  name: 'Pilsen', short: 'Pilsen', group: 'brown', price: 60,  rent: [4, 20, 60, 180, 320, 450] },
    { i: 4,  type: 'tax',     name: 'Cook County Tax', short: 'County Tax', amount: 200 },
    { i: 5,  type: 'rail',    name: 'Union Station', short: 'Union Station', group: 'rail', price: 200 },
    { i: 6,  type: 'street',  name: 'Humboldt Park', short: 'Humboldt Park', group: 'lblue', price: 100, rent: [6, 30, 90, 270, 400, 550] },
    { i: 7,  type: 'chance',  name: 'Chance', short: 'Chance' },
    { i: 8,  type: 'street',  name: 'Logan Square', short: 'Logan Square', group: 'lblue', price: 100, rent: [6, 30, 90, 270, 400, 550] },
    { i: 9,  type: 'street',  name: 'Wicker Park', short: 'Wicker Park', group: 'lblue', price: 120, rent: [8, 40, 100, 300, 450, 600] },
    { i: 10, type: 'jail',    name: 'Jail / Just Visiting', short: 'Jail' },
    { i: 11, type: 'street',  name: 'Andersonville', short: 'Andersonville', group: 'pink', price: 140, rent: [10, 50, 150, 450, 625, 750] },
    { i: 12, type: 'util',    name: 'City Electric', short: 'City Electric', group: 'util', price: 150 },
    { i: 13, type: 'street',  name: 'Ravenswood', short: 'Ravenswood', group: 'pink', price: 140, rent: [10, 50, 150, 450, 625, 750] },
    { i: 14, type: 'street',  name: 'Hyde Park', short: 'Hyde Park', group: 'pink', price: 160, rent: [12, 60, 180, 500, 700, 900] },
    { i: 15, type: 'rail',    name: 'Red Line', short: 'Red Line', group: 'rail', price: 200 },
    { i: 16, type: 'street',  name: 'Bucktown', short: 'Bucktown', group: 'orange', price: 180, rent: [14, 70, 200, 550, 750, 950] },
    { i: 17, type: 'chest',   name: 'Community Chest', short: 'Community Chest' },
    { i: 18, type: 'street',  name: 'Lakeview', short: 'Lakeview', group: 'orange', price: 180, rent: [14, 70, 200, 550, 750, 950] },
    { i: 19, type: 'street',  name: 'Wrigleyville', short: 'Wrigleyville', group: 'orange', price: 200, rent: [16, 80, 220, 600, 800, 1000] },
    { i: 20, type: 'parking', name: 'Free Parking', short: 'Free Parking' },
    { i: 21, type: 'street',  name: 'Old Town', short: 'Old Town', group: 'red', price: 220, rent: [18, 90, 250, 700, 875, 1050] },
    { i: 22, type: 'chance',  name: 'Chance', short: 'Chance' },
    { i: 23, type: 'street',  name: 'West Loop', short: 'West Loop', group: 'red', price: 220, rent: [18, 90, 250, 700, 875, 1050] },
    { i: 24, type: 'street',  name: 'River North', short: 'River North', group: 'red', price: 240, rent: [20, 100, 300, 750, 925, 1100] },
    { i: 25, type: 'rail',    name: 'Blue Line', short: 'Blue Line', group: 'rail', price: 200 },
    { i: 26, type: 'street',  name: 'Fulton Market', short: 'Fulton Market', group: 'yellow', price: 260, rent: [22, 110, 330, 800, 975, 1150] },
    { i: 27, type: 'street',  name: 'Lincoln Park', short: 'Lincoln Park', group: 'yellow', price: 260, rent: [22, 110, 330, 800, 975, 1150] },
    { i: 28, type: 'util',    name: 'Lake Water Works', short: 'Water Works', group: 'util', price: 150 },
    { i: 29, type: 'street',  name: 'Streeterville', short: 'Streeterville', group: 'yellow', price: 280, rent: [24, 120, 360, 850, 1025, 1200] },
    { i: 30, type: 'gotojail', name: 'Go To Jail', short: 'Go To Jail' },
    { i: 31, type: 'street',  name: 'Navy Pier', short: 'Navy Pier', group: 'green', price: 300, rent: [26, 130, 390, 900, 1100, 1275] },
    { i: 32, type: 'street',  name: 'Millennium Park', short: 'Millennium Park', group: 'green', price: 300, rent: [26, 130, 390, 900, 1100, 1275] },
    { i: 33, type: 'chest',   name: 'Community Chest', short: 'Community Chest' },
    { i: 34, type: 'street',  name: 'The Loop', short: 'The Loop', group: 'green', price: 320, rent: [28, 150, 450, 1000, 1200, 1400] },
    { i: 35, type: 'rail',    name: 'Metra', short: 'Metra', group: 'rail', price: 200 },
    { i: 36, type: 'chance',  name: 'Chance', short: 'Chance' },
    { i: 37, type: 'street',  name: 'Gold Coast', short: 'Gold Coast', group: 'dblue', price: 350, rent: [35, 175, 500, 1100, 1300, 1500] },
    { i: 38, type: 'tax',     name: 'Parking Ticket', short: 'Parking Ticket', amount: 100 },
    { i: 39, type: 'street',  name: 'Magnificent Mile', short: 'Mag Mile', group: 'dblue', price: 400, rent: [50, 200, 600, 1400, 1700, 2000] }
  ];

  var RAIL_RENT = [25, 50, 100, 200];   // by number of transit lines owned
  var UTIL_MULT = [4, 10];              // dice multiplier by number of utilities owned

  var RULES = {
    startCash: 1500,
    goSalary: 200,
    jailFine: 50,
    jailIndex: 10,
    goToJailIndex: 30,
    maxJailTurns: 3,
    houses: 32,
    hotels: 12,
    mortgageInterest: 0.10,
    minPlayers: 2,
    maxPlayers: 6,
    bills: [1, 5, 10, 20, 50, 100, 500],        // paper money denominations, smallest first
    startBills: [5, 5, 5, 6, 2, 2, 2]           // the classic $1,500 starting wallet, in the same order
  };

  // fx types: advance{to} | nearestRail | nearestUtil | money{amount} | jailFree |
  //           back{n} | jail | repairs{house,hotel} | payEach{amount} | collectEach{amount}
  var CARDS = {
    chance: [
      { id: 'w1',  text: 'Advance to GO. Collect $200.', fx: { type: 'advance', to: 0 } },
      { id: 'w2',  text: 'Advance to Magnificent Mile.', fx: { type: 'advance', to: 39 } },
      { id: 'w3',  text: 'Advance to River North. If you pass GO, collect $200.', fx: { type: 'advance', to: 24 } },
      { id: 'w4',  text: 'Advance to Andersonville. If you pass GO, collect $200.', fx: { type: 'advance', to: 11 } },
      { id: 'w5',  text: 'Advance to the nearest transit line. If it is unowned, you may buy it from the bank. If it is owned, pay the owner twice the rent.', fx: { type: 'nearestRail' } },
      { id: 'w6',  text: 'Advance to the nearest transit line. If it is unowned, you may buy it from the bank. If it is owned, pay the owner twice the rent.', fx: { type: 'nearestRail' } },
      { id: 'w7',  text: 'Advance to the nearest utility. If it is unowned, you may buy it from the bank. If it is owned, roll the dice and pay the owner 10 times the amount thrown.', fx: { type: 'nearestUtil' } },
      { id: 'w8',  text: 'The bank pays you a dividend of $50.', fx: { type: 'money', amount: 50 } },
      { id: 'w9',  text: 'Get Out of Jail Free. Keep this card until you need it, or trade it.', fx: { type: 'jailFree' } },
      { id: 'w10', text: 'Go back 3 spaces.', fx: { type: 'back', n: 3 } },
      { id: 'w11', text: 'Go to Jail. Go directly to Jail. Do not pass GO, do not collect $200.', fx: { type: 'jail' } },
      { id: 'w12', text: 'Make general repairs on all your property. Pay $25 for each house and $100 for each hotel.', fx: { type: 'repairs', house: 25, hotel: 100 } },
      { id: 'w13', text: 'Speeding fine. Pay $15.', fx: { type: 'money', amount: -15 } },
      { id: 'w14', text: 'Take a trip to Union Station. If you pass GO, collect $200.', fx: { type: 'advance', to: 5 } },
      { id: 'w15', text: 'You have been elected chairman of the board. Pay each player $50.', fx: { type: 'payEach', amount: 50 } },
      { id: 'w16', text: 'Your building loan matures. Collect $150.', fx: { type: 'money', amount: 150 } }
    ],
    chest: [
      { id: 'n1',  text: 'Advance to GO. Collect $200.', fx: { type: 'advance', to: 0 } },
      { id: 'n2',  text: 'Bank error in your favor. Collect $200.', fx: { type: 'money', amount: 200 } },
      { id: 'n3',  text: 'Doctor\'s fee. Pay $50.', fx: { type: 'money', amount: -50 } },
      { id: 'n4',  text: 'From the sale of stock you get $50.', fx: { type: 'money', amount: 50 } },
      { id: 'n5',  text: 'Get Out of Jail Free. Keep this card until you need it, or trade it.', fx: { type: 'jailFree' } },
      { id: 'n6',  text: 'Go to Jail. Go directly to Jail. Do not pass GO, do not collect $200.', fx: { type: 'jail' } },
      { id: 'n7',  text: 'Holiday fund matures. Collect $100.', fx: { type: 'money', amount: 100 } },
      { id: 'n8',  text: 'Income tax refund. Collect $20.', fx: { type: 'money', amount: 20 } },
      { id: 'n9',  text: 'It is your birthday. Collect $10 from every player.', fx: { type: 'collectEach', amount: 10 } },
      { id: 'n10', text: 'Life insurance matures. Collect $100.', fx: { type: 'money', amount: 100 } },
      { id: 'n11', text: 'Hospital fees. Pay $100.', fx: { type: 'money', amount: -100 } },
      { id: 'n12', text: 'School fees. Pay $50.', fx: { type: 'money', amount: -50 } },
      { id: 'n13', text: 'Receive a $25 consultancy fee.', fx: { type: 'money', amount: 25 } },
      { id: 'n14', text: 'You are assessed for street repairs. Pay $40 for each house and $115 for each hotel.', fx: { type: 'repairs', house: 40, hotel: 115 } },
      { id: 'n15', text: 'You won second prize in a beauty contest. Collect $10.', fx: { type: 'money', amount: 10 } },
      { id: 'n16', text: 'You inherit $100.', fx: { type: 'money', amount: 100 } }
    ]
  };

  var DECK_NAMES = { chance: 'Chance', chest: 'Community Chest' };

  // Player tokens (UI draws them as original SVG pictograms) and seat colours.
  var TOKENS = [
    { id: 'hotdog',  name: 'Hot Dog' },
    { id: 'pizza',   name: 'Deep Dish' },
    { id: 'train',   name: 'L Train' },
    { id: 'tower',   name: 'Skyscraper' },
    { id: 'sail',    name: 'Sailboat' },
    { id: 'star',    name: 'City Star' },
    { id: 'bike',    name: 'Bike' },
    { id: 'gust',    name: 'Gust of Wind' }
  ];
  var COLORS = ['#e4002b', '#1d6fd1', '#1f9d55', '#f08a24', '#8e44ad', '#111111'];

  var OWNABLE = SPACES.filter(function (s) { return s.type === 'street' || s.type === 'rail' || s.type === 'util'; })
                      .map(function (s) { return s.i; });

  CHI.DATA = {
    GROUPS: GROUPS, SPACES: SPACES, RAIL_RENT: RAIL_RENT, UTIL_MULT: UTIL_MULT,
    RULES: RULES, CARDS: CARDS, DECK_NAMES: DECK_NAMES, TOKENS: TOKENS, COLORS: COLORS,
    OWNABLE: OWNABLE, TITLE: 'Chicago-opoly'
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.DATA;
})(typeof window !== 'undefined' ? window : globalThis);
