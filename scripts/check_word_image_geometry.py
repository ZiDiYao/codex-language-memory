"""Render isolated image states in existing Chromium; never contact the app or image sources.

Requires an already installed Playwright Python package and Chromium/Chrome binary.
The synthetic PNGs are drawn locally on a canvas. All HTTP requests are intercepted.
"""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import re
import struct
import zlib

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1:38117"


def fixture():
    html = (ROOT / "web/index.html").read_text()
    figure = re.search(r'<figure id="quiz-image"[\s\S]*?</figure>', html).group()
    return """<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
<style>body{margin:0;padding:20px}.fixture{max-width:680px;margin:auto}.fixture>section{position:static;width:100%;max-height:none;margin:0 0 28px;padding:16px;border:1px solid var(--line);border-radius:14px}.fixture h2{margin:0 0 12px;font-size:16px}</style>
</head><body><main class="fixture"><section class="quiz-dialog"><h2>Isolated image geometry fixture</h2>
<h3 id="quiz-question-instruction">Complete the sentence</h3>""" + figure + """
<p id="quiz-context" class="quiz-context">The sample is visible below the image.</p>
<p id="quiz-meaning" class="quiz-meaning">A synthetic layout sample, with no learning records.</p>
<form id="quiz-answer-form"><label class="field-label" for="quiz-answer">Your answer</label>
<input id="quiz-answer" class="quiz-answer"><div class="dialog-actions quiz-answer-actions">
<button id="quiz-unknown" type="button" class="subtle">I don't know</button><button id="quiz-check" type="button" class="quiz-primary">Check answer</button>
</div></form></section><section id="card-panel"><h2>Expanded record, ready images</h2><div id="card-image-slot"></div>
<p id="card-text">The record text remains in the same position across ready pictures.</p></section></main>
<script type="module">
import {WordImageView,createWordImageView,WORD_IMAGES_RELEASE_ENABLED} from '/word-images.js';
const pick=id=>document.getElementById(id);
pick('quiz-image-placeholder').querySelector('span').textContent='Image unavailable. Use the sentence below.';
const args={root:pick('quiz-image'),image:pick('quiz-image-content'),credit:pick('quiz-image-credit'),placeholder:pick('quiz-image-placeholder'),quiz:true};
window.pausedView=new WordImageView(args);
window.view=new WordImageView({...args,releaseEnabled:true});
window.card=createWordImageView({releaseEnabled:true});pick('card-image-slot').append(card.root);
window.releaseEnabled=WORD_IMAGES_RELEASE_ENABLED;
window.samples={};
for(const[name,width,height]of[['portrait',120,240],['square',180,180],['wide',320,100]]){
 const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
 const c=canvas.getContext('2d');c.fillStyle='#d9e4e8';c.fillRect(0,0,width,height);
 c.fillStyle='#e22424';c.beginPath();c.arc(width/2,height/2,Math.min(width,height)/4,0,Math.PI*2);c.fill();
 samples[name]={status:'ready',data_url:canvas.toDataURL('image/png'),width,height,source_url:'https://commons.wikimedia.org/wiki/File:Local_fixture.png',author:'Fixture author',license:'CC0',license_url:'https://creativecommons.org/publicdomain/zero/1.0/'};
}
window.measure=()=>{
 const rect=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height}};
 const image=view.image,frame=view.root.querySelector('.word-image-frame'),stage=view.root.querySelector('.word-image-stage');
 const src=image.getAttribute('src');
 const result={loaded:view.loaded,figure:rect(view.root),frame:rect(frame),stage:rect(stage),format:frame.dataset.format,credit:rect(view.credit),objectFit:getComputedStyle(image).objectFit,natural:[image.naturalWidth,image.naturalHeight],source:src?{type:src.split(',')[0],length:src.length}:null,downstream:{}};
 for(const id of ['quiz-context','quiz-meaning','quiz-answer','quiz-unknown','quiz-check'])result.downstream[id]=rect(pick(id));
 return result;
};
window.renderSample=(name,credit='short')=>{
 let sample={...samples[name]};
 if(credit==='long')sample.author='Long public attribution '.repeat(24);
 if(credit==='none')for(const k of ['author','license','license_url','source_url'])delete sample[k];
 view.render(sample,{showPlaceholder:true});return measure();
};
window.fixtureReady=true;
</script></body></html>"""


def red_circle_bounds(png):
    """Read Chromium's RGB/RGBA screenshot without another image dependency."""
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    offset, compressed = 8, bytearray()
    while offset < len(png):
        length = struct.unpack(">I", png[offset:offset + 4])[0]
        kind, value = png[offset + 4:offset + 8], png[offset + 8:offset + 8 + length]
        if kind == b"IHDR":
            width, height, depth, color, _, _, interlace = struct.unpack(">IIBBBBB", value)
            assert depth == 8 and color in (2, 6) and interlace == 0
        if kind == b"IDAT": compressed.extend(value)
        offset += length + 12
    channels = 3 if color == 2 else 4
    raw, stride, previous, points = zlib.decompress(compressed), width * channels, bytearray(width * channels), []
    def paeth(a, b, c):
        p = a + b - c
        return min(((abs(p-a), 0, a), (abs(p-b), 1, b), (abs(p-c), 2, c)))[2]
    for y in range(height):
        start = y * (stride + 1)
        method, row = raw[start], bytearray(raw[start + 1:start + 1 + stride])
        for i in range(stride):
            a, b, c = row[i-channels] if i >= channels else 0, previous[i], previous[i-channels] if i >= channels else 0
            adjustment = (0, a, b, (a+b)//2, paeth(a,b,c))[method]
            row[i] = (row[i] + adjustment) & 255
        for x in range(width):
            r, g, b = row[x*channels:x*channels+3]
            if r > 180 and g < 80 and b < 80: points.append((x,y))
        previous = row
    assert points, "Synthetic reference circle was not painted"
    return {"width": max(x for x,y in points)-min(x for x,y in points)+1,
            "height": max(y for x,y in points)-min(y for x,y in points)+1}


def assert_stable(baseline, current, label):
    # The credit element may be display:none; its dedicated grid row must stay reserved.
    for group in ("figure", "stage"):
        for key, value in baseline[group].items():
            assert abs(current[group][key]-value) <= .5, (label, group, key, value, current[group][key])
    for name, rect in baseline["downstream"].items():
        for key, value in rect.items():
            assert abs(current["downstream"][name][key]-value) <= .5, (label, name, key, value, current["downstream"][name][key])


async def run(options):
    output = options.output.resolve(); output.mkdir(parents=True, exist_ok=True)
    document = fixture(); (output / "fixture.html").write_text(document)
    results = {"source": str(ROOT), "fixture_only": True, "external_requests": [], "viewports": []}
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=str(options.browser), headless=True,
                                          args=["--disable-background-networking", "--disable-component-update", "--no-first-run"])
        try:
            for label, width, height in [("desktop", 1440, 1000), ("compact", 390, 700), ("narrow", 320, 640)]:
                page = await browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=1, color_scheme="dark")
                async def route(request_route):
                    url = request_route.request.url
                    if url == ORIGIN + "/fixture": await request_route.fulfill(content_type="text/html", body=document)
                    elif url == ORIGIN + "/style.css": await request_route.fulfill(content_type="text/css", body=(ROOT / "web/style.css").read_text())
                    elif url == ORIGIN + "/word-images.js": await request_route.fulfill(content_type="text/javascript", body=(ROOT / "web/word-images.js").read_text())
                    else:
                        results["external_requests"].append(url)
                        await request_route.abort()
                await page.route("**/*", route)
                await page.goto(ORIGIN + "/fixture")
                await page.wait_for_function("window.fixtureReady===true")
                assert await page.evaluate("releaseEnabled") is False, "Production image pause must remain enabled"
                paused = await page.evaluate("pausedView.render(samples.square,{showPlaceholder:true});measure()")
                assert paused["source"] is None and paused["loaded"] is False
                baseline = await page.evaluate("view.render(null,{showPlaceholder:true});measure()")
                states = {"paused": paused, "placeholder": baseline}
                stage_height = 168 if label == "desktop" else 128
                assert abs(baseline["stage"]["height"]-stage_height) <= .5
                assert abs(baseline["figure"]["height"]-(stage_height+32)) <= .5
                for name in ["portrait", "square", "wide"]:
                    loading = await page.evaluate("name=>renderSample(name)", name)
                    assert loading["loaded"] is False
                    states[name+"_loading"] = loading
                    assert_stable(baseline, loading, name+"_loading")
                    await page.wait_for_function("view.loaded===true")
                    current = await page.evaluate("measure()")
                    assert_stable(baseline, current, name)
                    assert current["objectFit"] == "contain"
                    assert current["credit"]["height"] <= 24.5
                    assert current["format"] in ("square", "landscape")
                    ratio = current["frame"]["width"] / current["frame"]["height"]
                    assert min(abs(ratio-1), abs(ratio-16/9)) < .01, (name, ratio)
                    assert current["frame"]["width"] <= current["stage"]["width"] + .5
                    assert current["frame"]["height"] <= current["stage"]["height"] + .5
                    circle = red_circle_bounds(await page.locator("#quiz-image-content").screenshot())
                    assert abs(circle["width"]-circle["height"]) <= 2, (name, circle)
                    current["reference_circle"] = circle
                    states[name] = current
                    if name == "portrait": await page.screenshot(path=str(output / (label+"-portrait.png")), full_page=True)
                for credit in ["long", "none"]:
                    await page.evaluate("credit=>renderSample('wide',credit)", credit)
                    await page.wait_for_function("view.loaded===true")
                    current = await page.evaluate("measure()")
                    assert_stable(baseline, current, "credit_"+credit)
                    assert current["credit"]["height"] <= 24.5
                    states["credit_"+credit] = current
                await page.evaluate("view.render({status:'ready',data_url:'data:image/png;base64,YWJj'},{showPlaceholder:true})")
                await page.wait_for_function("view.image.getAttribute('src')===null")
                failed = await page.evaluate("measure()")
                assert_stable(baseline, failed, "failed")
                states["failed"] = failed
                await page.screenshot(path=str(output / (label+"-placeholder.png")), full_page=True)
                card_states = {}
                for name in ["portrait", "square", "wide"]:
                    await page.evaluate("name=>card.render(samples[name])", name)
                    await page.wait_for_function("card.loaded===true")
                    state = await page.evaluate("(()=>{const r=e=>{const b=e.getBoundingClientRect();return{x:b.x,y:b.y,width:b.width,height:b.height}};const f=card.root.querySelector('.word-image-frame');return{figure:r(card.root),text:r(document.getElementById('card-text')),frame:r(f),format:f.dataset.format,objectFit:getComputedStyle(card.image).objectFit}})()")
                    assert state["objectFit"] == "contain"
                    ratio = state["frame"]["width"] / state["frame"]["height"]
                    assert min(abs(ratio-1), abs(ratio-16/9)) < .01
                    if card_states:
                        first = next(iter(card_states.values()))
                        for group in ["figure", "text"]:
                            for key in first[group]: assert abs(first[group][key]-state[group][key]) <= .5
                    card_states[name] = state
                await page.evaluate("renderSample('wide','long')")
                await page.wait_for_function("view.loaded===true")
                await page.screenshot(path=str(output / (label+"-ready.png")), full_page=True)
                assert await page.evaluate("document.documentElement.scrollWidth<=innerWidth+1"), "Horizontal overflow"
                results["viewports"].append({"name": label, "width": width, "height": height, "states": states, "ready_card_states": card_states})
                await page.close()
        finally: await browser.close()
    assert results["external_requests"] == [], results["external_requests"]
    results["status"] = "passed"
    deltas = []
    for viewport in results["viewports"]:
        baseline = viewport["states"]["placeholder"]
        for state in viewport["states"].values():
            for group in ["figure", "stage"]:
                deltas.extend(abs(value-state[group][key]) for key,value in baseline[group].items())
            for name,rect in baseline["downstream"].items():
                deltas.extend(abs(value-state["downstream"][name][key]) for key,value in rect.items())
    results["summary"] = {"quiz_states": sum(len(v["states"]) for v in results["viewports"]),
        "ready_card_states": sum(len(v["ready_card_states"]) for v in results["viewports"]),
        "max_figure_stage_and_downstream_delta_px": max(deltas), "frame_formats": ["square:1:1", "landscape:16:9"],
        "red_circle_pixel_checks": 9, "horizontal_overflow": False}
    results["source_sha256"] = {name: hashlib.sha256((ROOT/name).read_bytes()).hexdigest() for name in ["web/style.css", "web/index.html", "web/word-images.js"]}
    results["limits"] = "Isolated production-component fixture; no live application account or Quiz session. Future opt-in images are exercised only by fixture constructor injection. Paused cards stay hidden; ready-card image formats are compared."
    (output / "geometry.json").write_text(json.dumps(results, indent=2)+"\n")
    print(json.dumps({"status": "passed", "viewports": len(results["viewports"]), **results["summary"], "external_requests": 0, "report": str(output/"geometry.json")}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", type=Path, default=Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
    parser.add_argument("--output", type=Path, default=ROOT / "reports/word-image-geometry")
    asyncio.run(run(parser.parse_args()))
