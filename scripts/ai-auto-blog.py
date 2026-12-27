#!/usr/bin/env python3
"""Create at most one FactZone Hindi article per India calendar day."""
import json
import os
import re
import sys
import hashlib
import xml.etree.ElementTree as ET
from datetime import datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo
from io import BytesIO

import firebase_admin
from firebase_admin import credentials, firestore
from google import genai
from google.genai import types
from PIL import Image
import requests

SITE = "https://factzone.online"
TRENDS_RSS = "https://trends.google.com/trending/rss?geo=IN"
TEXT_MODEL = "gemini-3.5-flash-lite"
IMAGE_MODEL = "gemini-3.1-flash-image"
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
FALLBACK_TOPICS = [
    ("बिजली कैसे बनती है और घरों तक कैसे पहुँचती है", "science"),
    ("पत्तियों का रंग हरा क्यों होता है", "science"),
    ("हिचकी क्यों आती है और डायफ्राम की क्या भूमिका होती है", "science"),
    ("पृथ्वी का चुंबकीय क्षेत्र कैसे काम करता है", "science"),
    ("इंटरनेट पर वेबसाइट कैसे खुलती है", "tech"),
    ("आर्टिफिशियल इंटेलिजेंस कैसे सीखता और जवाब देता है", "tech"),
    ("प्राचीन सभ्यताओं में समय कैसे मापा जाता था", "history"),
    ("गहरे समुद्र में जीव अंधेरे में कैसे रहते हैं", "mystery"),
    ("मधुमक्खियाँ फूलों का रास्ता कैसे पहचानती हैं", "viral"),
    ("नींद के दौरान हमारा मस्तिष्क क्या करता है", "science"),
    ("बादल कैसे बनते हैं और बारिश क्यों होती है", "science"),
    ("मोबाइल फोन में टच स्क्रीन कैसे काम करती है", "tech"),
]

def output(key, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")

def get_trends():
    try:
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
    except Exception as exc:
        print(f"Google Trends unavailable; using evergreen topic fallback. Details: {exc}")
        return []

def is_relevant(title):
    low = title.lower()
    # Match meaningful phrases/whole tokens; avoid accidental matches such as "ai" inside "Vaibhav".
    normalized = re.sub(r"[^a-z0-9\\u0900-\\u097f]+", " ", low)
    tokens = set(normalized.split())
    english_terms = {
        "science", "technology", "space", "earth", "nature", "history",
        "mystery", "invention", "discovery", "animal", "weather",
        "environment", "artificial intelligence", "internet"
    }
    hindi_terms = ("भारत", "विज्ञान", "तकनीक", "अंतरिक्ष", "पृथ्वी", "इतिहास",
                   "रहस्य", "प्रकृति", "मानव शरीर", "जानवर", "आविष्कार", "खोज")
    if any(term in low for term in hindi_terms):
        return True
    if any(term in low for term in ("cricket", "ipl", "match", "score", "player", "tournament", "football", "wicket")):
        return False
    return bool(tokens.intersection(english_terms) or {"artificial", "intelligence"}.issubset(tokens))

def slugify(value):
    value = value.strip().lower()
    value = re.sub(r"[^\w\u0900-\u097f]+", "-", value, flags=re.UNICODE)
    return re.sub(r"-+", "-", value).strip("-")[:110] or "factzone-article"

def clean_html_words(value):
    value = re.sub(r"<[^>]+>", " ", value or "")
    value = re.sub(r"&(?:nbsp|amp|quot|lt|gt);", " ", value)
    return len(value.split())

def parse_json_response(text):
    raw = (text or "").strip()
    if not raw:
        raise ValueError("Gemini returned an empty response. Check model/API access and response logs.")
    raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw, flags=re.I)
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        start, end = raw.find("{"), raw.rfind("}")
        if start >= 0 and end > start:
            return json.loads(raw[start:end + 1])
        raise ValueError("Gemini response was not valid JSON.")

def init_firestore():
    raw = os.environ.get("FIREBASE_SERVICE_ACCOUNT_FACTZONE", "").strip()
    if not raw:
        raise RuntimeError("Missing GitHub secret FIREBASE_SERVICE_ACCOUNT_FACTZONE")
    info = json.loads(raw)
    if not firebase_admin._apps:
        firebase_admin.initialize_app(credentials.Certificate(info))
    return firestore.client()

def generate_article(client, topic, preferred_category):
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
आप FactZone (https://factzone.online) के अनुभवी हिंदी जानकारी लेखक हैं।
आज का चुना हुआ विषय: {topic}
अनुशंसित कैटेगरी: {preferred_category}

इस विषय पर 600-900 शब्दों का मौलिक, सही, सरल और रोचक हिंदी लेख अनिवार्य रूप से लिखें।
विषय को अस्वीकार करके खाली title/content न लौटाएं। यदि किसी ताज़ा खबर की पुष्टि जरूरी हो,
तो खबर के बजाय विषय के स्थायी वैज्ञानिक/तकनीकी/ऐतिहासिक पहलू समझाएं।
कोई तथ्य, आंकड़ा, उद्धरण या वैज्ञानिक दावा न गढ़ें। अनिश्चित बात को निश्चित तथ्य न बताएं।
HTML content में केवल <h2>, <h3>, <p>, <ul>, <li>, <strong> जैसे टैग इस्तेमाल करें।
शुरुआत में परिचय, फिर स्पष्ट उपशीर्षकों के साथ विस्तृत व्याख्या और अंत में 3-4 FAQ दें।
अनावश्यक दोहराव, keyword stuffing और बेवजह लंबी भूमिका न रखें।
title खाली नहीं होना चाहिए। description हिंदी में लगभग 140-160 अक्षरों का हो।
slug छोटा URL-safe हो। image_prompt अंग्रेज़ी में 16:9 photorealistic educational editorial image,
विषय के अनुरूप, no text, no logo, no watermark.
केवल JSON लौटाएं और सभी छह fields भरें।
"""
    last_error = None
    for attempt in range(1, 4):
        try:
            result = client.models.generate_content(
                model=TEXT_MODEL,
                contents=prompt if attempt == 1 else (
                    prompt + "\\nपिछला प्रयास अधूरा था। इस बार पूरा JSON और 600-900 शब्दों का content दें।"
                ),
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                    response_schema=schema,
                    max_output_tokens=12000
                )
            )
            article = parse_json_response(result.text)
            title = (article.get("title") or "").strip()
            content = (article.get("content") or "").strip()
            category = (article.get("category") or preferred_category).strip().lower()
            words = clean_html_words(content)
            if title and words >= 450 and category in CATEGORIES:
                article["category"] = category
                print(f"Article draft validated: {words} words, category={category}.")
                return article
            print(f"Draft attempt {attempt} incomplete: title={'yes' if title else 'no'}, words={words}, category={category!r}.")
            last_error = f"incomplete article (title={bool(title)}, words={words}, category={category!r})"
        except Exception as exc:
            last_error = str(exc)
            print(f"Article generation attempt {attempt} failed: {last_error}")
    raise RuntimeError(f"Could not generate a valid article after 3 attempts: {last_error}")

def fallback_image_path(category):
    # Reuse an existing, locally hosted FactZone WebP when Gemini image quota is unavailable.
    choices = {
        "science": "bijli-kaise-banti-hai.webp",
        "tech": "5-technology-facts-jo-aapko-super-smart-bana-denge.webp",
        "history": "5-most-mysterious-places-on-earth-जहाँ-विज्ञान-भी-फेल-है.webp",
        "mystery": "3-am-sleep-mystery-रात-3-बजे-अचानक-आँख-खुलने-का-सच.webp",
        "viral": "5-technology-facts-jo-aapko-super-smart-bana-denge.webp",
    }
    candidate = ASSETS / choices.get(category, choices["science"])
    if not candidate.exists():
        raise RuntimeError(f"Fallback featured image is missing: {candidate}")
    return candidate

def generate_image(client, image_prompt, category):
    prompt = (
        "Create one high-quality photorealistic educational editorial photograph. "
        "Wide landscape 16:9 composition. No text, no lettering, no logo, no watermark. "
        + image_prompt
    )
    try:
        result = client.models.generate_content(
            model=IMAGE_MODEL,
            contents=prompt,
            config=types.GenerateContentConfig(response_modalities=["TEXT", "IMAGE"])
        )
        for candidate in (result.candidates or []):
            for part in (candidate.content.parts or []):
                if part.inline_data and part.inline_data.data:
                    return part.inline_data.data, None
        print(f"Image model {IMAGE_MODEL} returned no image; using existing FactZone image.")
    except Exception as exc:
        # Image generation is optional: a free-tier image quota of zero must not block article publishing.
        print(f"Image generation unavailable ({exc}); using existing FactZone image.")
    return None, fallback_image_path(category)

def main():
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Missing GEMINI_API_KEY")
    db = init_firestore()
    now = datetime.now(TZ)
    day_start = datetime.combine(now.date(), time.min, tzinfo=TZ)
    start_ms = int(day_start.timestamp() * 1000)

    existing = list(db.collection("posts").stream())
    for doc in existing:
        data = doc.to_dict() or {}
        created = data.get("createdAt")
        if isinstance(created, (int, float)) and created >= start_ms:
            print("An article already exists for today (IST); skipping to prevent duplicate posts.")
            output("created", "false")
            return 0

    trends = get_trends()
    candidates = [x for x in trends if is_relevant(x["title"])]
    if candidates:
        selected = candidates[0]
        topic = selected["title"]
        preferred_category = "science"
        low = topic.lower()
        if any(x in low for x in ("ai", "software", "internet", "phone", "technology", "app")):
            preferred_category = "tech"
        elif any(x in low for x in ("history", "ancient", "civilization")):
            preferred_category = "history"
        print(f"Selected Google Trends topic: {topic}")
    else:
        topic, preferred_category = FALLBACK_TOPICS[now.timetuple().tm_yday % len(FALLBACK_TOPICS)]
        print(f"No suitable Google Trends topic; selected evergreen FactZone topic: {topic}")

    client = genai.Client(api_key=api_key)
    article = generate_article(client, topic, preferred_category)
    title = (article.get("title") or "").strip()
    content = (article.get("content") or "").strip()
    category = (article.get("category") or preferred_category).strip().lower()
    description = (article.get("description") or "").strip()
    if not description:
        description = re.sub(r"<[^>]+>", " ", content).strip()[:155]
    slug = slugify(article.get("slug") or title)

    existing_slugs = {str((d.to_dict() or {}).get("slug", "")).lower() for d in existing}
    base, suffix = slug, 2
    while slug.lower() in existing_slugs:
        slug = f"{base}-{suffix}"
        suffix += 1

    image_prompt = (article.get("image_prompt") or "").strip()
    if not image_prompt:
        image_prompt = f"An accurate visual representation of {title}, educational science magazine photography."
    image_bytes, fallback_path = generate_image(client, image_prompt, category)

    ASSETS.mkdir(parents=True, exist_ok=True)
    if image_bytes:
        image_name = hashlib.sha1(slug.encode("utf-8")).hexdigest()[:12] + ".webp"
        image_path = ASSETS / image_name
        with Image.open(BytesIO(image_bytes)) as im:
            im.convert("RGB").save(image_path, "WEBP", quality=84, method=6)
        image_url = f"/assets/{image_name}"
    else:
        image_url = f"/assets/{fallback_path.name}"

    db.collection("posts").add({
        "title": title,
        "desc": description[:300],
        "image": image_url,
        "content": content,
        "category": category,
        "slug": slug,
        "createdAt": int(datetime.now(TZ).timestamp() * 1000)
    })
    print(f"Published Firestore post: {title} [{category}] /posts/{slug}.html")
    print(f"Featured image saved: {image_url}")
    output("created", "true")
    output("slug", slug)
    return 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"AI auto-blog failed: {exc}", file=sys.stderr)
        sys.exit(1)
