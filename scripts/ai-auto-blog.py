#!/usr/bin/env python3
"""Create at most one FactZone Hindi article per India calendar day."""
import json
import html
import os
import re
import sys
import hashlib
import base64
import time as time_module
import xml.etree.ElementTree as ET
from datetime import datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo
from io import BytesIO
from urllib.parse import quote_plus

import firebase_admin
from firebase_admin import credentials, firestore
from google import genai
from google.genai import types
from PIL import Image
import requests

SITE = "https://factzone.online"
TRENDS_RSS = "https://trends.google.com/trending/rss?geo=IN"
TEXT_MODEL = "gemini-3.5-flash-lite"
HORDE_API = "https://stablehorde.net/api/v2"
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

def research_topic(topic):
    """Collect recent Google News RSS leads; snippets are research leads, not proof."""
    feeds = [("hi", "IN:hi"), ("en", "IN:en")]
    collected = []
    seen = set()
    for language, edition in feeds:
        url = "https://news.google.com/rss/search?q=" + quote_plus(topic) + "&hl=" + language + "&gl=IN&ceid=" + edition
        try:
            response = requests.get(url, timeout=25, headers={"User-Agent": "Mozilla/5.0 FactZoneResearch/1.0"})
            response.raise_for_status()
            root = ET.fromstring(response.content)
            for item in root.findall(".//item"):
                title_text = (item.findtext("title") or "").strip()
                link = (item.findtext("link") or "").strip()
                summary = html.unescape(re.sub(r"<[^>]+>", " ", item.findtext("description") or ""))
                summary = re.sub(r"\s+", " ", summary).strip()
                source_node = item.find("source")
                publisher = (source_node.text or "").strip() if source_node is not None else ""
                published = (item.findtext("pubDate") or "").strip()
                key = link or title_text.lower()
                if title_text and key not in seen:
                    seen.add(key)
                    collected.append({"title": title_text, "publisher": publisher, "published": published, "summary": summary[:900], "url": link})
        except Exception as exc:
            print("Google News " + language + " RSS unavailable: " + str(exc))
    collected.sort(key=lambda item: item.get("published", ""), reverse=True)
    selected = collected[:8]
    print("Google News research collected " + str(len(selected)) + " source leads for: " + topic)
    for source in selected:
        print("Research source: " + source["publisher"] + " | " + source["title"] + " | " + source["url"])
    return selected

def is_relevant(title):
    low = (title or "").lower().strip()
    normalized = re.sub(r"[^a-z0-9\u0900-\u097f]+", " ", low)
    tokens = set(normalized.split())

    # Reject sports, celebrity/player and match-related trends before topic matching.
    excluded_terms = {
        "cricket", "ipl", "match", "score", "player", "tournament", "football",
        "wicket", "batsman", "batter", "bowler", "innings", "century", "runs",
        "cricketer", "sports", "u19", "under", "19", "suryavanshi", "vaibhav"
    }
    if tokens.intersection(excluded_terms) or any(
        phrase in low for phrase in ("under-19", "under 19", "world cup", "live score")
    ):
        return False

    hindi_terms = (
        "भारत", "विज्ञान", "तकनीक", "अंतरिक्ष", "पृथ्वी", "इतिहास",
        "रहस्य", "प्रकृति", "मानव शरीर", "जानवर", "आविष्कार", "खोज",
        "पर्यावरण", "मौसम", "समुद्र", "ऊर्जा", "बिजली"
    )
    if any(term in low for term in hindi_terms):
        return True

    english_words = {
        "science", "technology", "space", "earth", "nature", "history",
        "mystery", "invention", "discovery", "animal", "weather",
        "environment", "internet", "software", "artificial", "intelligence",
        "astronomy", "biology", "physics", "chemistry", "climate", "ocean",
        "energy", "electricity", "health", "computer", "robot", "robotics"
    }
    return bool(tokens.intersection(english_words))

def slugify(value):
    value = value.strip().lower()
    value = re.sub(r"[^\w\u0900-\u097f]+", "-", value, flags=re.UNICODE)
    return re.sub(r"-+", "-", value).strip("-")[:110] or "factzone-article"

def clean_html_words(value):
    value = re.sub(r"<[^>]+>", " ", value or "")
    value = re.sub(r"&(?:nbsp|amp|quot|lt|gt);", " ", value)
    return len(value.split())

def meaningful_tokens(value):
    """Return useful Hindi/English topic words for a conservative relevance check."""
    normalized = re.sub(r"[^a-z0-9\u0900-\u097f]+", " ", (value or "").lower())
    stopwords = {
        "the", "and", "for", "with", "from", "into", "about", "what", "why",
        "how", "does", "this", "that", "are", "is", "में", "का", "की", "के",
        "और", "से", "को", "है", "हैं", "क्या", "क्यों", "कैसे", "एक", "यह",
        "वे", "पर", "द्वारा", "लिए", "तक", "या", "भी", "होता", "होती", "होते"
    }
    return {token for token in normalized.split() if len(token) > 2 and token not in stopwords}

def topic_alignment_issue(topic, title, content):
    """Flag clear title/opening mismatches; avoid rejecting Hindi translations of English trends."""
    title_words = meaningful_tokens(title)
    opening_text = re.sub(r"<[^>]+>", " ", (content or "")[:2200])
    opening_words = meaningful_tokens(opening_text)
    if title_words and not (title_words & opening_words):
        return "article opening does not share a distinctive word with its title"

    topic_words = meaningful_tokens(topic)
    # Compare topic words only when the topic and generated Hindi title share a script.
    topic_has_hindi = bool(re.search(r"[\\u0900-\\u097f]", topic or ""))
    title_has_hindi = bool(re.search(r"[\\u0900-\\u097f]", title or ""))
    if topic_words and topic_has_hindi == title_has_hindi:
        if not (topic_words & title_words):
            return "generated title shares no distinctive word with the selected topic"
        if not (topic_words & opening_words):
            return "article opening does not mention a distinctive word from the selected topic"
    return ""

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

def generate_article(client, topic, preferred_category, research_sources):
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

Google News से मिले हालिया स्रोत-संकेत (RSS शीर्षक और उपलब्ध सारांश; इन्हें पूर्ण लेख या अंतिम प्रमाण न समझें):
{json.dumps(research_sources, ensure_ascii=False, indent=2)}

इस विषय पर 800-1100 शब्दों का मौलिक, सही, सरल और रोचक हिंदी लेख अनिवार्य रूप से लिखें।
विषय को अस्वीकार करके खाली title/content न लौटाएं। यदि स्रोत-संकेत उपलब्ध हों, तो उनसे विषय की हालिया पृष्ठभूमि समझें; RSS snippets को अंतिम प्रमाण न मानें।
महत्वपूर्ण/ताज़ा दावों को कम-से-कम दो स्वतंत्र स्रोत-संकेतों से समर्थन मिलने पर ही निश्चित रूप में लिखें।
स्रोतों में मतभेद हो या पर्याप्त प्रमाण न हो, तो दावे को सीमित/अनिश्चित बताएं या छोड़ दें।
यदि कोई स्रोत उपलब्ध न हो, तो विषय के स्थायी और अच्छी तरह स्थापित तथ्यों पर लेख लिखें।
किसी भी स्थिति में तथ्य, आंकड़े, तारीख, उद्धरण या वैज्ञानिक दावा अपनी ओर से न गढ़ें।
HTML content में केवल <h2>, <h3>, <p>, <ul>, <li>, <strong> जैसे टैग इस्तेमाल करें।
शुरुआत में परिचय, फिर स्पष्ट उपशीर्षकों के साथ विस्तृत व्याख्या, जरूरी उदाहरण/प्रक्रिया और अंत में 4-5 FAQ दें। विषय कैसे काम करता है, क्यों महत्वपूर्ण है, इसकी सीमाएं और आम गलतफहमियां भी समझाएं।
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
                    prompt + "\\nपिछला प्रयास अधूरा या विषय से असंगत था। title, लेख की शुरुआत और पूरा content चुने हुए विषय से स्पष्ट रूप से मेल खाना चाहिए। इस बार पूरा JSON और 800-1100 शब्दों का content दें।"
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
            alignment_issue = topic_alignment_issue(topic, title, content)
            if title and words >= 650 and category in CATEGORIES and not alignment_issue:
                article["category"] = category
                print(f"Article draft validated: {words} words, category={category}.")
                return article
            print(
                f"Draft attempt {attempt} failed checks: title={'yes' if title else 'no'}, "
                f"words={words}, category={category!r}, relevance={alignment_issue or 'ok'}."
            )
            last_error = (
                f"incomplete or mismatched article (title={bool(title)}, words={words}, "
                f"category={category!r}, relevance={alignment_issue or 'ok'})"
            )
        except Exception as exc:
            last_error = str(exc)
            print(f"Article generation attempt {attempt} failed: {last_error}")
    raise RuntimeError(f"Could not generate a valid article after 3 attempts: {last_error}")

def generate_image(image_prompt, title, slug):
    api_key = os.environ.get("STABLE_HORDE_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Missing GitHub Actions secret STABLE_HORDE_API_KEY")

    prompt = (
        "Photorealistic educational editorial image for a Hindi informational article. "
        "Wide 16:9 landscape composition, clear central subject, professional magazine photography, "
        "natural realistic details, balanced cinematic lighting. No text, no lettering, no logo, no watermark. "
        + image_prompt
    )
    headers = {
        "apikey": api_key,
        "Client-Agent": "FactZone:AutoBlog:1.0",
        "Content-Type": "application/json",
    }
    payload = {
        "prompt": prompt,
        "params": {
            "width": 576,
            "height": 320,
            "steps": 25,
            "n": 1,
            "cfg_scale": 7.0,
        },
        "nsfw": False,
        "censor_nsfw": True,
        "slow_workers": True,
        "r2": False,
    }

    print("Submitting a fresh featured-image request to Stable Horde...")
    response = requests.post(
        f"{HORDE_API}/generate/async",
        headers=headers,
        json=payload,
        timeout=60,
    )
    if response.status_code not in (200, 202):
        raise RuntimeError(
            f"Stable Horde rejected image request ({response.status_code}): "
            f"{response.text[:700]}"
        )
    job = response.json()
    job_id = job.get("id")
    if not job_id:
        raise RuntimeError(f"Stable Horde response did not contain a job ID: {job}")

    print(f"Stable Horde job accepted: {job_id}")
    max_wait_seconds = 14 * 60
    poll_interval = 15
    waited = 0
    while waited < max_wait_seconds:
        time_module.sleep(poll_interval)
        waited += poll_interval
        check_response = requests.get(
            f"{HORDE_API}/generate/check/{job_id}",
            headers=headers,
            timeout=30,
        )
        check_response.raise_for_status()
        check = check_response.json()

        if check.get("faulted"):
            raise RuntimeError(f"Stable Horde image job failed: {check}")
        if check.get("is_possible") is False:
            raise RuntimeError(
                "Stable Horde reports that this image request is not currently possible. "
                "Try again later or simplify the image prompt."
            )
        if check.get("done"):
            break
        print(
            f"Waiting for Stable Horde image... {waited // 60}m "
            f"(queue position: {check.get('queue_position', 'unknown')})"
        )
    else:
        raise TimeoutError(
            f"Stable Horde did not finish image job {job_id} within "
            f"{max_wait_seconds // 60} minutes. No post was published."
        )

    status_response = requests.get(
        f"{HORDE_API}/generate/status/{job_id}",
        headers=headers,
        timeout=45,
    )
    status_response.raise_for_status()
    status = status_response.json()
    generations = status.get("generations") or []
    if not generations or not generations[0].get("img"):
        raise RuntimeError(f"Stable Horde finished without returning an image: {status}")

    image_value = generations[0]["img"]
    if image_value.startswith(("http://", "https://")):
        image_response = requests.get(image_value, timeout=90)
        image_response.raise_for_status()
        image_bytes = image_response.content
    else:
        encoded = image_value
        if encoded.startswith("data:") and "," in encoded:
            encoded = encoded.split(",", 1)[1]
        try:
            image_bytes = base64.b64decode(encoded, validate=False)
        except Exception as exc:
            raise RuntimeError(f"Could not decode Stable Horde image data: {exc}") from exc

    if not image_bytes:
        raise RuntimeError("Stable Horde returned an empty image. No post was published.")

    # Validate the newly generated image before writing it to the site's assets.
    try:
        with Image.open(BytesIO(image_bytes)) as generated:
            generated.verify()
    except Exception as exc:
        raise RuntimeError(f"Stable Horde returned an invalid image: {exc}") from exc

    image_name = hashlib.sha1(
        f"{slug}:{job_id}".encode("utf-8")
    ).hexdigest()[:16] + ".webp"
    image_path = ASSETS / image_name
    ASSETS.mkdir(parents=True, exist_ok=True)
    with Image.open(BytesIO(image_bytes)) as generated:
        generated.convert("RGB").save(image_path, "WEBP", quality=86, method=6)

    print(f"Fresh Stable Horde image saved: /assets/{image_name}")
    return f"/assets/{image_name}"

def main():
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Missing GEMINI_API_KEY")
    db = init_firestore()
    now = datetime.now(TZ)
    day_start = datetime.combine(now.date(), time.min, tzinfo=TZ)
    start_ms = int(day_start.timestamp() * 1000)

    existing = list(db.collection("posts").stream())

    # One-time correction: this article discusses the digital/technology side
    # of Ayushman Bharat, so keep it in the Tech category.
    for doc in existing:
        data = doc.to_dict() or {}
        if str(data.get("slug", "")).lower() == "ayushman-bharat-yojana":
            if data.get("category") != "tech":
                doc.reference.update({"category": "tech"})
                print("Corrected existing post category: ayushman-bharat-yojana -> tech")
                output("corrected", "true")
            break

    today_count = 0
    for doc in existing:
        data = doc.to_dict() or {}
        created = data.get("createdAt")
        if isinstance(created, (int, float)) and created >= start_ms:
            today_count += 1

    if today_count >= 2:
        print("Two articles have already been published today (IST); daily limit reached.")
        output("created", "false")
        return 0
    print(f"Articles already published today (IST): {today_count}/2")

    trends = get_trends()
    candidates = [x for x in trends if is_relevant(x["title"])]
    if candidates:
        selected = candidates[0]
        topic = selected["title"]
        preferred_category = "science"
        low = topic.lower()
        topic_tokens = set(re.sub(r"[^a-z0-9]+", " ", low).split())
        if topic_tokens.intersection({"ai", "software", "internet", "phone", "technology", "app", "computer", "robot"}):
            preferred_category = "tech"
        elif topic_tokens.intersection({"history", "ancient", "civilization"}):
            preferred_category = "history"
        print(f"Selected Google Trends topic: {topic}")
    else:
        topic, preferred_category = FALLBACK_TOPICS[now.timetuple().tm_yday % len(FALLBACK_TOPICS)]
        print(f"No suitable Google Trends topic; selected evergreen FactZone topic: {topic}")

    research_sources = research_topic(topic)
    client = genai.Client(api_key=api_key)
    article = generate_article(client, topic, preferred_category, research_sources)
    researched_content = (article.get("content") or "").strip()
    if research_sources:
        source_items = []
        for source in research_sources:
            source_url = html.escape(source.get("url", ""), quote=True)
            source_title = html.escape(source.get("title", ""))
            publisher = html.escape(source.get("publisher", ""))
            if source_url.startswith(("https://", "http://")):
                label = (publisher + ": " if publisher else "") + source_title
                source_items.append("<li><a href=\"" + source_url + "\" target=\"_blank\" rel=\"noopener noreferrer\">" + label + "</a></li>")
        if source_items:
            researched_content += "\n<h2>संदर्भ और आगे पढ़ें</h2>\n<p>लेख की तैयारी में नीचे दिए गए हालिया समाचार स्रोतों के उपलब्ध शीर्षक और सारांश देखे गए हैं। विस्तृत जानकारी और संदर्भ के लिए मूल स्रोत पढ़ें।</p>\n<ul>" + "\n".join(source_items) + "</ul>"
            article["content"] = researched_content
            print("Added " + str(len(source_items)) + " Google News source links to the article.")
    title = (article.get("title") or "").strip()
    content = (article.get("content") or "").strip()
    category = (article.get("category") or preferred_category).strip().lower()

    # Prefer Tech when the actual article is substantially about digital systems,
    # software, AI, computers, or technology, even if the model labels it Science.
    category_text = f"{topic} {title} {content}".lower()
    tech_signals = (
        "digital", "डिजिटल", "तकनीक", "प्रौद्योगिकी", "technology",
        "software", "सॉफ्टवेयर", "computer", "कंप्यूटर", "artificial intelligence",
        "कृत्रिम बुद्धिमत्ता", "ai ", "machine learning", "मशीन लर्निंग",
        "app", "ऐप", "online portal", "ऑनलाइन पोर्टल", "database", "डेटाबेस",
        "cyber", "साइबर", "internet", "इंटरनेट", "मोबाइल ऐप", "e-governance"
    )
    if any(signal in category_text for signal in tech_signals):
        category = "tech"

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
    # A fresh image is mandatory. If Stable Horde fails, abort before Firestore publishing.
    image_url = generate_image(image_prompt, title, slug)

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
