#!/usr/bin/env python3
"""Create at most one FactZone Hindi article per India calendar day."""
import json
import os
import re
import sys
import hashlib
import xml.etree.ElementTree as ET
from datetime import datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import firebase_admin
from firebase_admin import credentials, firestore
from google import genai
from google.genai import types
from PIL import Image
from io import BytesIO
import requests

SITE = "https://factzone.online"
TRENDS_RSS = "https://trends.google.com/trending/rss?geo=IN"
TZ = ZoneInfo("Asia/Kolkata")
ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "assets"
CATEGORIES = {"science", "tech", "history", "mystery", "viral"}
KEYWORDS = (
    "science", "technology", "space", "earth", "nature", "human body",
    "history", "mystery", "invention", "discovery", "animal", "weather",
    "environment", "artificial intelligence", "ai", "internet", "भारत",
    "विज्ञान", "तकनीक", "अंतरिक्ष", "पृथ्वी", "इतिहास", "रहस्य",
    "प्रकृति", "मानव शरीर", "जानवर", "आविष्कार", "खोज"
)

def output(key, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")

def get_trends():
    response = requests.get(TRENDS_RSS, timeout=25, headers={"User-Agent": "FactZone-AutoBlog/1.0"})
    response.raise_for_status()
    root = ET.fromstring(response.content)
    items = []
    for item in root.findall(".//item"):
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        if title:
            items.append({"title": title, "link": link})
    return items[:30]

def is_relevant(title):
    low = title.lower()
    return any(k.lower() in low for k in KEYWORDS)

def slugify(value):
    value = value.strip().lower()
    value = re.sub(r"[^\w\u0900-\u097f]+", "-", value, flags=re.UNICODE)
    return re.sub(r"-+", "-", value).strip("-")[:110] or "factzone-article"

def init_firestore():
    raw = os.environ.get("FIREBASE_SERVICE_ACCOUNT_FACTZONE", "").strip()
    if not raw:
        raise RuntimeError("Missing GitHub secret FIREBASE_SERVICE_ACCOUNT_FACTZONE")
    info = json.loads(raw)
    if not firebase_admin._apps:
        firebase_admin.initialize_app(credentials.Certificate(info))
    return firestore.client()

def main():
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Missing GEMINI_API_KEY")
    db = init_firestore()
    now = datetime.now(TZ)
    day_start = datetime.combine(now.date(), time.min, tzinfo=TZ)
    start_ms = int(day_start.timestamp() * 1000)
    # Hard cap: no more than one AI post on any India calendar day.
    existing = list(db.collection("posts").stream())
    for doc in existing:
        data = doc.to_dict() or {}
        created = data.get("createdAt")
        if isinstance(created, (int, float)) and created >= start_ms:
            print("An article already exists for today (IST); skipping.")
            output("created", "false")
            return 0

    trends = get_trends()
    candidates = [x for x in trends if is_relevant(x["title"])]
    if not candidates:
        print("No FactZone-relevant Google Trends topic today; skipping publication.")
        output("created", "false")
        return 0

    client = genai.Client(api_key=api_key)
    schema = {
        "type": "OBJECT",
        "properties": {
            "title": {"type": "STRING"},
            "description": {"type": "STRING"},
            "slug": {"type": "STRING"},
            "category": {"type": "STRING", "enum": ["science", "tech", "history", "mystery", "viral"]},
            "content": {"type": "STRING"},
            "image_prompt": {"type": "STRING"}
        },
        "required": ["title", "description", "slug", "category", "content", "image_prompt"]
    }
    prompt = f"""
आप FactZone (https://factzone.online) के वरिष्ठ हिंदी विज्ञान/ज्ञान लेखक हैं।
नीचे Google Trends India RSS से मिले विषय हैं। केवल FactZone के विज्ञान, तकनीक,
इतिहास, रहस्य या रोचक तथ्यों से वास्तविक रूप से संबंधित एक विषय चुनें।
यदि कोई विषय सुरक्षित, स्पष्ट और उपयोगी लेख के लिए उपयुक्त न हो तो JSON में
title को खाली रखें। राजनीति, दुर्घटना, अपराध, अफवाह, शेयर/क्रिप्टो टिप्स,
सेलिब्रिटी गॉसिप या अपुष्ट breaking news पर लेख न बनाएं।

विषय-सूची (शीर्षक और RSS लिंक):
{json.dumps(candidates, ensure_ascii=False)}

चुने गए विषय पर 600-900 शब्दों का मौलिक, तथ्यात्मक और सरल हिंदी लेख लिखें।
सिर्फ सामान्यतः स्थापित जानकारी बताएं; ताज़ा/विशिष्ट दावे या आंकड़े न गढ़ें।
HTML content में <h2>, <h3>, <p>, <ul>, <li>, <strong> का उपयोग करें।
शुरुआत में स्पष्ट परिचय, फिर क्रमबद्ध व्याख्या, अंत में 3-4 संक्षिप्त FAQ रखें।
शीर्षक स्वाभाविक और उपयोगकर्ता-केंद्रित हो; description 150-160 अक्षरों के करीब।
slug छोटा, URL-safe और हिंदी/अंग्रेज़ी अक्षरों वाला हो। image_prompt अंग्रेज़ी में
16:9 photorealistic educational editorial image, no text, no logo, no watermark.
केवल JSON लौटाएं।
"""
    result = client.models.generate_content(
        model="gemini-3.5-flash-lite",
        contents=prompt,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=schema,
            temperature=0.7
        )
    )
    article = json.loads(result.text or "{}")
    title = (article.get("title") or "").strip()
    content = (article.get("content") or "").strip()
    category = (article.get("category") or "").strip().lower()
    word_count = len(re.sub(r"<[^>]+>", " ", content).split())

    # If the first draft is too short, ask Gemini once to expand it before rejecting it.
    if title and category in CATEGORIES and word_count < 450:
        print(f"First draft is short ({word_count} words); requesting one expansion.")
        expand_prompt = f"""
नीचे FactZone के लिए तैयार हिंदी लेख का HTML content दिया गया है।
इसे तथ्य बदले बिना विस्तार देकर कम-से-कम 600 और अधिकतम 900 शब्दों का बनाएं।
विषय से न भटकें, अनावश्यक दोहराव न करें, उपयोगी व्याख्या और 3-4 FAQ रखें।
केवल HTML content लौटाएं, कोई Markdown code fence या अतिरिक्त टिप्पणी नहीं।

{content}
"""
        expanded = client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=expand_prompt,
            config=types.GenerateContentConfig(temperature=0.5)
        )
        expanded_content = (expanded.text or "").strip()
        expanded_words = len(re.sub(r"<[^>]+>", " ", expanded_content).split())
        if expanded_words > word_count:
            content = expanded_content
            word_count = expanded_words
            print(f"Expanded draft: {word_count} words.")

    if not title or word_count < 450 or category not in CATEGORIES:
        reasons = []
        if not title:
            reasons.append("title is empty")
        if word_count < 450:
            reasons.append(f"content has only {word_count} words (minimum 450)")
        if category not in CATEGORIES:
            reasons.append(f"invalid category: {category!r}")
        print("Generated article failed validation: " + "; ".join(reasons) + ". Nothing was published.")
        output("created", "false")
        return 0

    slug = slugify(article.get("slug") or title)
    existing_slugs = {str((d.to_dict() or {}).get("slug", "")).lower() for d in existing}
    base, suffix = slug, 2
    while slug.lower() in existing_slugs:
        slug = f"{base}-{suffix}"
        suffix += 1

    image_prompt = (article.get("image_prompt") or "").strip()
    if not image_prompt:
        raise RuntimeError("Gemini did not return an image prompt")
    image_result = client.models.generate_content(
        model="gemini-2.5-flash-image",
        contents=image_prompt + " Wide 16:9 composition, high quality, realistic educational editorial photography.",
        config=types.GenerateContentConfig(response_modalities=["TEXT", "IMAGE"])
    )
    image_bytes = None
    for candidate in (image_result.candidates or []):
        for part in (candidate.content.parts or []):
            if part.inline_data and part.inline_data.data:
                image_bytes = part.inline_data.data
                break
        if image_bytes:
            break
    if not image_bytes:
        raise RuntimeError("Gemini image generation returned no image; article was not published")

    ASSETS.mkdir(parents=True, exist_ok=True)
    image_name = hashlib.sha1(slug.encode("utf-8")).hexdigest()[:12] + ".webp"
    image_path = ASSETS / image_name
    with Image.open(BytesIO(image_bytes)) as im:
        im.convert("RGB").save(image_path, "WEBP", quality=84, method=6)
    image_url = f"/assets/{image_name}"

    # Match the exact field names/types written by admin.html.
    db.collection("posts").add({
        "title": title,
        "desc": (article.get("description") or "").strip()[:300],
        "image": image_url,
        "content": content,
        "category": category,
        "slug": slug,
        "createdAt": int(datetime.now(TZ).timestamp() * 1000)
    })
    print(f"Published Firestore post: {title} [{category}] /posts/{slug}.html")
    output("created", "true")
    output("slug", slug)
    return 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"AI auto-blog failed: {exc}", file=sys.stderr)
        sys.exit(1)
