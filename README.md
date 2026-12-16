# Wsof-sigwx

Weather-only data feed for the Ultimate WSOF flying-phase tool (OEKF / KFAA). No keys, no secrets, nothing about operations.

`sigwx.json` is rebuilt by a scheduled GitHub Actions job (`.github/workflows/sigwx.yml`) from two free public sources:

* AWC WAFS SIGWX GeoJSON ("autosigwx": CB, turbulence, icing, volcano, TC, radiation, jets), https://aviationweather.gov/data/products/autosigwx/
* Jeddah FIR (OEJD) SIGMETs, https://aviationweather.gov/api/data/isigmet?format=json

It is clipped to a 100 NM circle round OEKF and a +/-50 NM corridor along each OEKF-to-alternate leg
(OEGS, OESD, OERK, OEDM, OEPS, OEHL, OEAH, OEDR, OEPA, OESN) for the 0600-1800 local flying day (every 3-hour WAFS step, 03Z-15Z).
After 1800L it switches to the next day.

The phone tool reads `https://raw.githubusercontent.com/jameswilcox28-ux/Wsof-sigwx/main/sigwx.json` (the host sends `Access-Control-Allow-Origin: *`).

**WAFS SIGWX is FL100 and above only and is not for briefing.** It is situational awareness. METAR, TAF and SIGMET stay the low-level products.

## Schedule (UTC)

* `45 5,11,17,23`: about 15 minutes after each AWC run (05:30, 11:30, 17:30, 23:30Z)
* `20 *`: hourly, for SIGMETs

The file is only committed when its content changes, or as a heartbeat after about 3 hours (`--heartbeat-min 170`), so the history stays small
and the scheduled workflow is never idle long enough for GitHub to pause it (GitHub pauses schedules in public repos after 60 days without repo activity).

## Run it by hand

```
node sigwx-relay.mjs --out sigwx.json --cache .cache --text sigwx.txt     # Node 20+, no dependencies
```

Exit 0 = file written (or left alone). Exit 2 = no usable SIGWX at all; the old file stays online and the Actions run turns red.

## Files

| File | What |
|---|---|
| `sigwx-relay.mjs` | the relay (Node 20, no dependencies) |
| `sigwx.json` | the published feed (about 4-12 KB) |
| `.github/workflows/sigwx.yml` | schedule, build, commit-if-changed |
| `package.json` | `npm run build` and the Node version |

Schema (v1): `v, source, note, fetched, run, day, flyingDay{from,to}, corridorNm, areaNm, box[lon0,lat0,lon1,lat1], places{ICAO:[lon,lat]}, legs{ICAO:[bearing,nm]},`
`steps[{valid, local, run, F, err?, feats[{t,s,lo,hi,low,al,txt,area,legs[],d{},near?,poly|line|pt}]}], sigmets[{fir,series,hazard,qual,lo,hi,from,to,sev,area,legs[],low,al,txt,poly?,nogeom?}], alerts[], sigmetFetched, sigmetStale?, sigmetError?, problems?`.
`low` = reaches training levels (base open or at/below FL100). `al` = alert flag (TS/CB, volcano, TC, radiation, SEV TURB/ICE at training levels, TS/VA/TC/DS/SS or SEV TURB/ICE/MTW SIGMET over the area or a leg).
