// Where guides are made ahead: a city, its center, how far around it to look (km), and at most how many places.
// Bigger numbers for the cities where visitors walk most.
const cities = (km, most, text) => text.trim().split("\n").map((line) => {
  const [name, lat, lng] = line.split("|").map((part) => part.trim());
  return { name, lat: Number(lat), lng: Number(lng), km, most };
});

const LIST = [
  ...cities(9, 110, `
    Paris, France | 48.8580 | 2.3400
    London, United Kingdom | 51.5080 | -0.1200
    Rome, Italy | 41.8986 | 12.4790
    New York City, United States | 40.7500 | -73.9850
    Barcelona, Spain | 41.3900 | 2.1700
    Tokyo, Japan | 35.6850 | 139.7600
    San Francisco, United States | 37.7900 | -122.4200
    Washington, D.C., United States | 38.8950 | -77.0300
    Chicago, United States | 41.8850 | -87.6300
    Berlin, Germany | 52.5170 | 13.3900
    Istanbul, Turkey | 41.0150 | 28.9750
  `),
  ...cities(8, 60, `
    Amsterdam, Netherlands | 52.3700 | 4.8950
    Vienna, Austria | 48.2080 | 16.3700
    Prague, Czech Republic | 50.0870 | 14.4200
    Madrid, Spain | 40.4170 | -3.7030
    Lisbon, Portugal | 38.7130 | -9.1400
    Florence, Italy | 43.7710 | 11.2540
    Venice, Italy | 45.4350 | 12.3350
    Milan, Italy | 45.4650 | 9.1880
    Budapest, Hungary | 47.4990 | 19.0450
    Athens, Greece | 37.9750 | 23.7270
    Edinburgh, United Kingdom | 55.9510 | -3.1900
    Dublin, Ireland | 53.3450 | -6.2620
    Munich, Germany | 48.1390 | 11.5750
    Copenhagen, Denmark | 55.6800 | 12.5800
    Stockholm, Sweden | 59.3270 | 18.0710
    Kyoto, Japan | 35.0100 | 135.7600
    Los Angeles, United States | 34.0600 | -118.3000
    Boston, United States | 42.3570 | -71.0630
    Philadelphia, United States | 39.9520 | -75.1600
    New Orleans, United States | 29.9540 | -90.0700
    Austin, United States | 30.2700 | -97.7430
    Seattle, United States | 47.6090 | -122.3350
    San Diego, United States | 32.7250 | -117.1600
    Miami, United States | 25.7800 | -80.1700
    Houston, United States | 29.7500 | -95.3700
    San Antonio, United States | 29.4250 | -98.4900
    Las Vegas, United States | 36.1200 | -115.1700
    Toronto, Canada | 43.6500 | -79.3830
    Montreal, Canada | 45.5050 | -73.5600
    Mexico City, Mexico | 19.4300 | -99.1450
    Sydney, Australia | -33.8650 | 151.2090
    Singapore | 1.2880 | 103.8500
    Hong Kong | 22.2950 | 114.1700
    Seoul, South Korea | 37.5700 | 126.9850
    Bangkok, Thailand | 13.7500 | 100.5000
    Beijing, China | 39.9100 | 116.3950
    Jerusalem | 31.7770 | 35.2300
    Cairo, Egypt | 30.0450 | 31.2400
    Buenos Aires, Argentina | -34.6080 | -58.3800
    Rio de Janeiro, Brazil | -22.9400 | -43.1900
  `),
  ...cities(7, 32, `
    Brussels, Belgium | 50.8470 | 4.3550
    Bruges, Belgium | 51.2090 | 3.2250
    Antwerp, Belgium | 51.2190 | 4.4010
    Rotterdam, Netherlands | 51.9200 | 4.4800
    Hamburg, Germany | 53.5500 | 9.9930
    Cologne, Germany | 50.9400 | 6.9580
    Dresden, Germany | 51.0520 | 13.7380
    Nuremberg, Germany | 49.4540 | 11.0770
    Salzburg, Austria | 47.8000 | 13.0440
    Zurich, Switzerland | 47.3710 | 8.5420
    Geneva, Switzerland | 46.2040 | 6.1480
    Lyon, France | 45.7620 | 4.8300
    Nice, France | 43.7000 | 7.2700
    Marseille, France | 43.2960 | 5.3720
    Bordeaux, France | 44.8400 | -0.5730
    Strasbourg, France | 48.5820 | 7.7480
    Naples, Italy | 40.8480 | 14.2550
    Bologna, Italy | 44.4940 | 11.3430
    Turin, Italy | 45.0700 | 7.6860
    Verona, Italy | 45.4390 | 10.9930
    Pisa, Italy | 43.7200 | 10.4000
    Palermo, Italy | 38.1150 | 13.3610
    Seville, Spain | 37.3870 | -5.9920
    Granada, Spain | 37.1770 | -3.5920
    Valencia, Spain | 39.4720 | -0.3760
    Bilbao, Spain | 43.2620 | -2.9350
    Porto, Portugal | 41.1450 | -8.6120
    Oslo, Norway | 59.9120 | 10.7430
    Helsinki, Finland | 60.1700 | 24.9450
    Reykjavik, Iceland | 64.1460 | -21.9400
    Tallinn, Estonia | 59.4370 | 24.7450
    Riga, Latvia | 56.9490 | 24.1060
    Vilnius, Lithuania | 54.6830 | 25.2870
    Warsaw, Poland | 52.2400 | 21.0100
    Krakow, Poland | 50.0610 | 19.9370
    Bucharest, Romania | 44.4350 | 26.1000
    Belgrade, Serbia | 44.8180 | 20.4570
    Zagreb, Croatia | 45.8130 | 15.9770
    Dubrovnik, Croatia | 42.6410 | 18.1080
    Split, Croatia | 43.5080 | 16.4400
    Thessaloniki, Greece | 40.6320 | 22.9470
    Oxford, United Kingdom | 51.7530 | -1.2560
    Cambridge, United Kingdom | 52.2050 | 0.1190
    Bath, United Kingdom | 51.3810 | -2.3590
    York, United Kingdom | 53.9600 | -1.0820
    Liverpool, United Kingdom | 53.4040 | -2.9860
    Manchester, United Kingdom | 53.4800 | -2.2430
    Glasgow, United Kingdom | 55.8620 | -4.2550
    Belfast, United Kingdom | 54.5970 | -5.9300
    Cardiff, United Kingdom | 51.4810 | -3.1790
    Osaka, Japan | 34.6850 | 135.5050
    Taipei, Taiwan | 25.0440 | 121.5400
    Shanghai, China | 31.2350 | 121.4850
    Kuala Lumpur, Malaysia | 3.1500 | 101.7050
    Delhi, India | 28.6400 | 77.2200
    Mumbai, India | 18.9400 | 72.8300
    Dubai, United Arab Emirates | 25.2100 | 55.2800
    Tel Aviv, Israel | 32.0700 | 34.7750
    Marrakesh, Morocco | 31.6270 | -7.9860
    Cape Town, South Africa | -33.9250 | 18.4240
    Melbourne, Australia | -37.8150 | 144.9660
    Vancouver, Canada | 49.2850 | -123.1200
    Quebec City, Canada | 46.8120 | -71.2080
    Ottawa, Canada | 45.4230 | -75.6980
    Portland, United States | 45.5200 | -122.6760
    Denver, United States | 39.7430 | -104.9900
    Nashville, United States | 36.1620 | -86.7800
    Memphis, United States | 35.1430 | -90.0520
    Atlanta, United States | 33.7600 | -84.3880
    Savannah, United States | 32.0770 | -81.0910
    Charleston, United States | 32.7790 | -79.9330
    Dallas, United States | 32.7810 | -96.7980
    Fort Worth, United States | 32.7520 | -97.3330
    St. Louis, United States | 38.6290 | -90.1950
    Minneapolis, United States | 44.9790 | -93.2650
    Detroit, United States | 42.3320 | -83.0480
    Cleveland, United States | 41.5000 | -81.6930
    Pittsburgh, United States | 40.4410 | -80.0000
    Baltimore, United States | 39.2870 | -76.6120
    Salt Lake City, United States | 40.7670 | -111.8910
    Santa Fe, United States | 35.6870 | -105.9380
    Honolulu, United States | 21.3000 | -157.8500
    Havana, Cuba | 23.1380 | -82.3550
    Lima, Peru | -12.0500 | -77.0350
    Cusco, Peru | -13.5170 | -71.9780
    Santiago, Chile | -33.4380 | -70.6500
    Bogota, Colombia | 4.6000 | -74.0730
    Sao Paulo, Brazil | -23.5500 | -46.6400
  `),
  // Single sights far from a big city, so only a few places around each.
  ...cities(3, 3, `
    Agra, India | 27.1750 | 78.0420
    Giza, Egypt | 29.9790 | 31.1340
    Machu Picchu, Peru | -13.1630 | -72.5450
    Petra, Jordan | 30.3290 | 35.4440
    Angkor, Cambodia | 13.4125 | 103.8670
    Stonehenge, United Kingdom | 51.1789 | -1.8262
    Versailles, France | 48.8049 | 2.1204
    Pompeii, Italy | 40.7510 | 14.4870
    Chichen Itza, Mexico | 20.6830 | -88.5686
    Mount Rushmore, United States | 43.8791 | -103.4591
    Niagara Falls | 43.0799 | -79.0747
    Neuschwanstein, Germany | 47.5576 | 10.7498
    Mont-Saint-Michel, France | 48.6360 | -1.5115
    Hollywood, United States | 34.1341 | -118.3217
    Vatican City | 41.9022 | 12.4533
  `),
];

/** Cole's four first, then the most visited ones, and then the rest in the order above. */
const FIRST = ["Austin", "Dallas", "Houston", "Paris", "London", "New York City", "Rome", "Tokyo", "Madrid", "Barcelona", "Amsterdam", "Milan",
  "San Francisco", "Los Angeles", "Washington", "Chicago", "Istanbul", "Bangkok", "Singapore", "Hong Kong", "Seoul", "Berlin", "Vienna", "Prague",
  "Lisbon", "Athens", "Florence", "Venice", "San Antonio", "New Orleans", "Las Vegas", "Miami", "Boston", "Kyoto", "Osaka", "Dubai", "Sydney"];
const rank = ({ name }) => { const i = FIRST.findIndex((first) => name.startsWith(first)); return i < 0 ? FIRST.length : i; };
export const CITIES = LIST.map((city) => (rank(city) < 4 ? { ...city, km: Math.max(city.km, 12), most: 150 } : city)).sort((a, b) => rank(a) - rank(b));
