//! Ported from `services/agent/src/live/replyGuards.ts`. Every pattern and
//! branch mirrors the TypeScript original; parity is asserted by the TS
//! side's corpus test against both implementations.

use std::collections::HashSet;

use crate::regexes::{first_word, is_match, normalize, rx};

const OPENERS_KEPT: usize = 5;
const SHORT: usize = 3;
const LONG: usize = 5;

/// JS string length (UTF-16 code units), for the thresholds that use it.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn js_slice(s: &str, from_byte: usize) -> &str {
    &s[from_byte.min(s.len())..]
}

rx!(sight_opener, r"(?i)^(?:i can see|i see|i'?m seeing)\b");
pub fn opener_key(s: &str) -> String {
    let n = normalize(s);
    if is_match(sight_opener(), &n) {
        return "i see".to_string();
    }
    n.split(' ').take(3).collect::<Vec<_>>().join(" ")
}

rx!(detail_re, r"(?i)\b(explain|in detail|more about|elaborate|walk me through|step by step|why (?:does|do|did|is)|how (?:does|do|did) .{5,})\b");
pub fn asks_for_detail(text: &str) -> bool {
    js_len(text) > 240 || is_match(detail_re(), text)
}

rx!(time_re, r"(?i)\b(?:what|which)\s+(?:time|date|day)\b|\btime is it\b|\btoday'?s date\b|\bwhat day\b");
pub fn asks_for_time(text: &str) -> bool {
    is_match(time_re(), text)
}

fn replace_groups(re: &fancy_regex::Regex, text: &str, group1_only: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for caps in re.captures_iter(text) {
        let Ok(caps) = caps else { continue };
        let m = caps.get(1).unwrap();
        let whole = caps.get(0).unwrap();
        out.push_str(&text[last..m.start()]);
        out.push_str(m.as_str());
        if !group1_only {
            // Both TS patterns are `(group)\s+...` with the repeat as the
            // whole match's tail: keeping group 1 IS the replacement.
            let _ = whole;
        }
        last = m.end();
        // Skip any trailing part of the whole match (the repeated segment):
        // the next search resumes after the whole match in JS; emulate by
        // jumping `last` to the whole match end when group1_only is false.
        if !group1_only {
            last = whole.end();
        }
    }
    out.push_str(&text[last..]);
    out
}

/// "around us all around us" → "around us". Two or more words, never "very very".
pub fn collapse_repeat(s: &str) -> String {
    rx!(repeat1, r"(?i)\b((?:\w+\s+){1,2}\w+)\s+\1\b");
    rx!(repeat2, r"(?i)\b((?:\w+\s+)\w+)\s+\w{1,5}\s+\1\b");
    rx!(repeat_sentence, r"(?i)([^.!?\n]{12,}[.!?])\s*\1");
    let mut prev = String::new();
    let mut out = s.to_string();
    for _ in 0..3 {
        if out == prev {
            break;
        }
        prev = out.clone();
        out = replace_groups(repeat1(), &out, false);
        out = replace_groups(repeat2(), &out, false);
        out = replace_groups(repeat_sentence(), &out, false);
    }
    out
}

rx!(mood_tag, r"(?i)^\s*\[(warm|playful|serious|curious|tired|excited)\]\s*");
rx!(mood_maybe, r"(?i)^\s*\[[a-z]{0,9}$");

const META_SENTENCE_PATS: &[&str] = &[
    r"(?i)\bwon'?t (?:mention|read|say|bring up)\b[^.]{0,60}\b(?:time|clock|date|that|it)\b",
    r"(?i)\b(?:will not|never) (?:mention|read out|say|repeat)\b[^.]{0,60}\b(?:time|clock|date|that|it)\b",
    r"(?i)\bread it out unless\b",
    r"(?i)\buse (?:that|the) time only\b",
    r"(?i)\buse (?:it|that) (?:for|to) (?:work out|calculate|figure out)\b",
    r"(?i)\bwork out (?:the )?times?\b[^.]{0,40}\bmention",
    r"(?i)\bkeep (?:that|it) in (?:mind|the background)\b",
    r"(?i)\bi'?ll keep (?:that|it) in mind\b",
    r"(?i)\bremember that time is\b",
    r"(?i)\bfor (?:calculations?|scheduling) only\b",
    r"(?i)\bi'?ll follow (?:that|the|your) (?:instruction|rule|guideline|lead)\b",
    r"(?i)\bwon'?t bring (?:that|it) up again\b",
    r"(?i)\bnot going to (?:mention|read|say)\b[^.]{0,50}\b(?:time|clock|date|that|it)\b",
    // The persona layer itself, read back: the model narrating how it was told
    // to behave instead of answering as them. Never ordinary speech.
    r"(?i)\b(?:adopt|assume|take on)\s+(?:the\s+)?persona\b",
    r"(?i)\banswering (?:this|the) (?:one )?reply as\b",
    r"(?i)\b(?:stay|staying) in character for this reply\b",
    r"(?i)^(?:the|that) instruction[.!]?$",
    // Identity disclaimers from a small model that forgot its character card.
    r"(?i)\b(?:i'?m|i am)\s+(?:just|only|merely)\s+(?:a\s+|an\s+)?(?:computer|program|ai|language model|chatbot|bot|assistant)\b(?!\s+(?:guy|nerd|geek|person|user|scientist|engineer|programmer|hobbyist|lover|kid|fan|manager))",
    r"(?i)\b(?:i'?m|i am)\s+(?:just\s+)?(?:a\s+|an\s+)?(?:chatbot|ai assistant)\b",
    r"(?i)\bas an (?:ai|language model|ai assistant)\b",
];

fn meta_sentence_res() -> &'static Vec<fancy_regex::Regex> {
    use std::sync::OnceLock;
    static R: OnceLock<Vec<fancy_regex::Regex>> = OnceLock::new();
    R.get_or_init(|| META_SENTENCE_PATS.iter().map(|p| fancy_regex::Regex::new(p).expect("meta pattern")).collect())
}

rx!(bare_ack, r"(?i)^(understood|got it|okay|ok|noted|right|sure|fine|alright|yeah|yep|yup|yes|aha|oh|oops|hmm|mm)[.!]?$");

fn same_short_sentence(a: &str, b: &str) -> bool {
    let na = normalize(a);
    let nb = normalize(b);
    let wa: Vec<&str> = na.split(' ').filter(|w| !w.is_empty()).collect();
    let wb: Vec<&str> = nb.split(' ').filter(|w| !w.is_empty()).collect();
    !wa.is_empty() && wa.len() <= 5 && wa.len() == wb.len() && wa == wb
}

rx!(meta_maybe, r"(?i)\b(won'?t|will not|never|read it out|use that time|keep (?:that|it) in mind|follow that|work out times?|as you asked|instructed)\b");

pub fn is_meta_sentence(sentence: &str) -> bool {
    let s = sentence.trim();
    meta_sentence_res().iter().any(|re| is_match(re, s))
}

rx!(identity_disclaimer_re, r"(?i)\b(?:i'?m|i am)\s+(?:just|only|merely)\s+(?:a\s+|an\s+)?(?:computer|program|ai|language model|chatbot|bot|assistant)\b(?!\s+(?:guy|nerd|geek|person|user|scientist|engineer|programmer|hobbyist|lover|kid|fan|manager))|\b(?:i'?m|i am)\s+(?:just\s+)?(?:a\s+|an\s+)?(?:chatbot|ai assistant)\b|\bas an (?:ai|language model|ai assistant)\b");
pub fn is_identity_disclaimer(sentence: &str) -> bool {
    is_match(identity_disclaimer_re(), sentence.trim())
}

rx!(action_claim, r"(?i)\b(?:i(?:'m| am|'ll| will|'ve| have)?|let me)\s+(?:now\s+)?(?:delet(?:e|ed|ing)|mov(?:e|ed|ing)|creat(?:e|ed|ing)|writ(?:e|ten|ing)|open(?:ed|ing)?|sav(?:e|ed|ing)|send(?:ing|t)?|schedul(?:e|ed|ing)|updat(?:e|ed|ing)|renam(?:e|ed|ing)|remov(?:e|ed|ing)|run(?:ning)?)\b");
rx!(done_shape, r"(?i)(?:^|[.!?]\s+)done\b|\b(?:is|are|was|were|has been|have been) (?:now )?(?:deleted|moved|saved|created|sent|updated|removed|in the trash)\b|,\s*(?:deleted|moved|saved|created|sent|updated|removed)\b");
rx!(action_offer, r"(?i)\bi can (?:certainly |definitely )?(?:build|create|write|make|delete|remove|open|save|send|schedule|move|rename|update)\b|\bi(?:'m| am) going to (?:build|create|write|make|put|place|name|delete|move|open|save)\b");
// Roster claims only count in a roster sentence ("I added him to the call",
// "he's on the roster"), so "I'll add that to my notes" never buys a retry.
rx!(roster_context, r"(?i)\b(?:call|roster|three-way|on the line|in the call)\b");
const NOT_A_NAME: &[&str] = &["I", "Ill", "Im", "Id", "Ive", "A", "An", "The", "Well", "So", "Okay", "And", "But", "Yes", "No", "Sure", "Alright", "Got", "Done", "Right", "Now", "Hey", "Oh", "Ah", "Hmm", "Let", "That", "This", "It", "He", "She", "They", "We", "You", "If", "When", "Then", "Also", "Maybe", "Sorry", "Thanks", "Thank"];
/// A roster sentence: about the call/roster, or naming someone (a capitalised
/// name). "I added him to the call" yes; "I'll add that to my notes" no.
fn roster_scope(s: &str) -> bool {
    if is_match(roster_context(), s) {
        return true;
    }
    for w in s.split_whitespace() {
        let clean: String = w.chars().filter(|c| c.is_alphabetic()).collect();
        if clean.len() < 3 || NOT_A_NAME.contains(&clean.as_str()) {
            continue;
        }
        let mut ch = clean.chars();
        if matches!(ch.next(), Some(c) if c.is_uppercase()) {
            return true;
        }
    }
    false
}
rx!(roster_claim, r"(?i)\b(?:i(?:'m| am|'ll| will|'ve| have)?|let me|he's|she's|they're|already|officially|is|are|was|were|has been|have been)\b[^.!?]{0,40}\b(?:add(?:ed|ing)?|brought|bring(?:ing)?|put(?:ting)?|invit(?:e|ed|ing)|joined|on the (?:call|roster)|in the (?:call|roster))\b|\b(?:joined|is on|is in) the (?:call|roster)\b");
pub fn claims_unbacked_action(said: &str) -> bool {
    is_match(action_claim(), said)
        || is_match(done_shape(), said)
        || is_match(action_offer(), said)
        || (roster_scope(said) && is_match(roster_claim(), said))
}

rx!(request_intent, r"(?i)\b(?:delete|remove|create|make|write|open|save|send|schedule|update|rename|move|run|build|fix|install|download)\b");
rx!(roster_request, r"(?i)\b(?:bring|add|put|invite|kick|summon)\s+(?:[A-Z][a-z]+|him|her|them)\b|\b(?:bring|add|put|invite|kick|summon)\b[^.!?]{0,30}\b(?:on|off|to|in)\s+(?:the\s+)?(?:call|roster|line)\b");
pub fn looks_like_request(user_text: &str) -> bool {
    is_match(request_intent(), user_text) || is_match(roster_request(), user_text)
}

rx!(file_intent, r"(?i)\b(?:html|file|game|script|code|page|document|markdown|json|css|js|ts|rust|python)\b");
rx!(file_verb, r"(?i)\b(?:create|build|write|make|generate|save|put)\b");
pub fn retry_note_for(user_text: &str) -> String {
    if is_match(file_intent(), user_text) && is_match(file_verb(), user_text) {
        return "[You have NOT done that yet: no tool ran this turn. Call write_file NOW with the path (use Desktop/<name> when they said desktop) and the complete file content. If you cannot write files, say so plainly in one sentence.]".to_string();
    }
    "[You have NOT done that yet: no tool ran this turn. Do it now by calling the tool, or say plainly that you can't do it.]".to_string()
}

rx!(stage_re, r"^\s*(?:\([^)]*\)[\s,]*)+");
rx!(voice_stage, r"(?i)\s*\([^)]*\b(?:voice|tone|accent|delivery)\b[^)]*\)");
rx!(clock_prefix1, r"(?i)^(?:the\s+)?time is\s+\d{1,2}:\d{2}[^.!?\n]*[.!?]\s*");
rx!(clock_prefix2, r"(?i)^(?:it'?s|it is)\s+(?:now\s+)?\d{1,2}:\d{2}\s*(?:[ap]m)?[^.!?\n]*[.!?]\s*");
rx!(clock_maybe, r"(?i)^(?:\d{1,2}:?\d{0,2}|the time|time is|it'?s|it is)");
rx!(clock_meta, r"(?:[A-Z][a-z]+,\s*)?I remember that time is [^.]*\.\s*(?:I won'?t mention the time[^.]*\.\s*)?|I won'?t mention the time[^.]*\.\s*|Scheduling reference only[,:]?[^.]*\.\s*");
rx!(disclaimer_re, r"(?i)^I'?m a language model,?\s*(?:so\s*)?I don'?t (?:experience|have) feelings[^.!?\n]*[.!?]\s*");
rx!(disclaimer_maybe, r"(?i)^I'?m a(?: language model)?$");
rx!(ai_maybe, r"(?i)^As an A(?:I)?$");

pub struct GuardOpts {
    pub openers: Vec<String>,
    pub user_text: String,
    pub recent_sentences: Vec<String>,
    pub recent_texts: Option<Vec<String>>,
    pub repair: bool,
    pub max_sentences: Option<usize>,
    pub live_sources: Option<Vec<String>>,
    pub scene: bool,
    pub owner_name: Option<String>,
    pub owner_name_recently: bool,
    pub speaker_name: Option<String>,
}

rx!(unseen_screen, r"(?i)\b(i can see|i'm seeing|i see|looking at)\b[^.]{0,60}\b(screen|instagram|post|page|browser|safari)\b");
rx!(unseen_camera, r"(?i)\b(i can see|i'm seeing|i see) you\b");
pub fn unseen_claim(sentence: &str, live_sources: &[String]) -> bool {
    if !live_sources.iter().any(|s| s == "screen") && is_match(unseen_screen(), sentence) {
        return true;
    }
    if !live_sources.iter().any(|s| s == "camera") && is_match(unseen_camera(), sentence) {
        return true;
    }
    false
}

rx!(owner_third, r"(?i)\b(?:he|him|his|the (?:person|man|guy)|this guy|that guy)\b");
rx!(screen_mention, r"(?i)\b(?:on (?:the|your) (?:screen|picture|photo|image)|in (?:the|that) (?:picture|photo|image|screen)|shared screen|instagram|safari|browser|photo|picture|screenshot|post|page|profile|caption|likes)\b");
pub fn owner_in_third_person(sentence: &str) -> bool {
    is_match(owner_third(), sentence) && !is_match(screen_mention(), sentence)
}

const THIRD_TO_SECOND_PATS: &[(&str, &str)] = &[
    (r"(?i)\bhe's got\b", "you've got"),
    (r"(?i)\bhe's\b", "you're"),
    (r"(?i)\bhe is\b", "you are"),
    (r"(?i)\bhe was\b", "you were"),
    (r"(?i)\bhe has\b", "you have"),
    (r"(?i)\bhe looks\b", "you look"),
    (r"(?i)\bhe seems\b", "you seem"),
    (r"(?i)\bhe appears\b", "you appear"),
    (r"(?i)\bhe wears\b", "you wear"),
    (r"(?i)\bhe sounds\b", "you sound"),
    (r"(?i)\bhe likes\b", "you like"),
    (r"(?i)\bhe loves\b", "you love"),
    (r"(?i)\bhe wants\b", "you want"),
    (r"(?i)\bhe knows\b", "you know"),
    (r"(?i)\bhe smiles\b", "you smile"),
    (r"(?i)\bhe sits\b", "you sit"),
    (r"(?i)\bhe stands\b", "you stand"),
    (r"(?i)\bhis\b", "your"),
    (r"(?i)\bhim\b", "you"),
    (r"(?i)\bhe\b", "you"),
];

fn third_to_second_res() -> &'static Vec<(fancy_regex::Regex, &'static str)> {
    use std::sync::OnceLock;
    static R: OnceLock<Vec<(fancy_regex::Regex, &'static str)>> = OnceLock::new();
    R.get_or_init(|| {
        THIRD_TO_SECOND_PATS
            .iter()
            .map(|(p, r)| (fancy_regex::Regex::new(p).expect("third-to-second pattern"), *r))
            .collect()
    })
}

rx!(lead_noun, r#"(?i)^(\s*["“]?)(?:the person|the man|this guy|that guy)\b(?:'s)?(?=\s+(?:is|was|has|had|looks?|seems?|appears?|wears?|sounds?|smiles?|sits?|stands?)\b)"#);

fn replace_all_literal(re: &fancy_regex::Regex, text: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for m in re.find_iter(text) {
        let Ok(m) = m else { continue };
        out.push_str(&text[last..m.start()]);
        out.push_str(replacement);
        last = m.end();
    }
    out.push_str(&text[last..]);
    out
}

fn second_person_verb(w: &str) -> Option<&'static str> {
    let lower = w.to_ascii_lowercase().replace('’', "'");
    Some(match lower.as_str() {
        "is" => "are",
        "was" => "were",
        "has" => "have",
        "does" => "do",
        "isn't" => "aren't",
        "wasn't" => "weren't",
        "hasn't" => "haven't",
        "doesn't" => "don't",
        "looks" => "look",
        "seems" => "seem",
        "sounds" => "sound",
        "wears" => "wear",
        "likes" => "like",
        "loves" => "love",
        "wants" => "want",
        "knows" => "know",
        "shows" => "show",
        "shares" => "share",
        "says" => "say",
        "tells" => "tell",
        "sees" => "see",
        "goes" => "go",
        "comes" => "come",
        "makes" => "make",
        "takes" => "take",
        "gives" => "give",
        "gets" => "get",
        "keeps" => "keep",
        "sits" => "sit",
        "stands" => "stand",
        "smiles" => "smile",
        "feels" => "feel",
        "thinks" => "think",
        "remembers" => "remember",
        "saved" => "saved",
        "can" => "can",
        "will" => "will",
        "would" => "would",
        "should" => "should",
        "could" => "could",
        _ => return None,
    })
}

/// The owner's own name said back in the third person ("George is showing
/// me…") is still him, the same law as he/him when a camera or the screen is
/// live. Possessives become "your"; the verb after the name agrees with "you".
fn owner_name_to_second_person(sentence: &str, owner_name: Option<&str>) -> String {
    let Some(name) = owner_name.map(str::trim).filter(|n| !n.is_empty()) else {
        return sentence.to_string();
    };
    let esc = escape_regex_literal(name);
    let Ok(name_re) = fancy_regex::Regex::new(&format!(r"(?i)\b{}(?:['’]s)?\b", esc)) else {
        return sentence.to_string();
    };
    let mut named = String::with_capacity(sentence.len());
    let mut last = 0usize;
    let mut changed = false;
    for m in name_re.find_iter(sentence) {
        let Ok(m) = m else { continue };
        changed = true;
        named.push_str(&sentence[last..m.start()]);
        let lower = m.as_str().to_lowercase();
        if lower.ends_with("'s") || lower.ends_with("’s") {
            named.push_str("your");
        } else {
            named.push_str("you");
        }
        last = m.end();
    }
    named.push_str(&sentence[last..]);
    if !changed {
        return sentence.to_string();
    }
    let Ok(verb_re) = fancy_regex::Regex::new(r"(?i)\byou\s+([A-Za-z]+(?:['’][a-z]+)?)") else {
        return named;
    };
    let mut out = String::with_capacity(named.len());
    let mut last2 = 0usize;
    for caps in verb_re.captures_iter(&named) {
        let Ok(caps) = caps else { continue };
        let whole = caps.get(0).unwrap();
        out.push_str(&named[last2..whole.start()]);
        let word = caps.get(1).unwrap().as_str();
        match second_person_verb(word) {
            Some(to) => {
                out.push_str("you ");
                out.push_str(to);
            }
            None => out.push_str(whole.as_str()),
        }
        last2 = whole.end();
    }
    out.push_str(&named[last2..]);
    out
}

pub fn to_second_person(sentence: &str, owner_name: Option<&str>) -> String {
    let mut out = owner_name_to_second_person(sentence, owner_name);
    if owner_in_third_person(&out) {
        if let Ok(Some(caps)) = lead_noun().captures(&out) {
            let whole = caps.get(0).unwrap();
            let g1 = caps.get(1).unwrap().as_str().to_string();
            let switched = format!("{}{}He{}", &out[..whole.start()], g1, &out[whole.end()..]);
            out = switched;
        }
        for (re, replacement) in third_to_second_res() {
            out = replace_all_literal(re, &out, replacement);
        }
    }
    if out == sentence {
        return sentence.to_string();
    }
    capitalize_first_letter(&out)
}

fn capitalize_first_letter(s: &str) -> String {
    // /^(\s*["“]?)(\p{L})/u → uppercase that letter.
    let mut chars = s.char_indices();
    let mut idx = 0usize;
    for (i, ch) in &mut chars {
        idx = i;
        if ch.is_whitespace() || ch == '"' || ch == '“' {
            continue;
        }
        if ch.is_alphabetic() {
            let mut out = String::with_capacity(s.len());
            out.push_str(&s[..i]);
            out.extend(ch.to_uppercase());
            out.push_str(&s[i + ch.len_utf8()..]);
            return out;
        }
        break;
    }
    let _ = idx;
    s.to_string()
}

pub fn same_sentence(a: &str, b: &str) -> bool {
    let words = |s: &str| -> HashSet<String> {
        normalize(s).split(' ').filter(|w| !w.is_empty()).map(|w| w.to_string()).collect()
    };
    let wa = words(a);
    let wb = words(b);
    if wa.len() < 4 || wb.len() < 4 {
        return false;
    }
    let inter = wa.intersection(&wb).count() as f64;
    let union = (wa.len() + wb.len()) as f64 - inter;
    union > 0.0 && inter / union >= 0.7
}

rx!(quote_attribution, r"(?i)\b(?:the words are|the phrase is|you said|you told me|i said|you called|words were)\b");
rx!(quoted_re, r#"["“]([^"”]{4,})["”]"#);
pub fn is_fabricated_quote(sentence: &str, recent_texts: &[String], user_text: &str) -> bool {
    if !is_match(quote_attribution(), sentence) {
        return false;
    }
    let mut quotes: Vec<String> = Vec::new();
    for caps in quoted_re().captures_iter(sentence) {
        let Ok(caps) = caps else { continue };
        let q = normalize(caps.get(1).unwrap().as_str());
        if !q.is_empty() {
            quotes.push(q);
        }
    }
    if quotes.is_empty() {
        return false;
    }
    let mut hay_src = recent_texts.to_vec();
    hay_src.push(user_text.to_string());
    let hay = normalize(&hay_src.join("\n"));
    quotes.iter().any(|q| !hay.contains(q.as_str()))
}

rx!(reactive_user, r"(?i)\b(i am|i'm|i was|i would|i want|i like|i love|i feel|i think|my|me|do you|did you|are you|can you|what|why|how|really)\b");
pub fn reacts_to(text: &str, repair: bool) -> bool {
    repair || is_match(reactive_user(), text)
}

rx!(description_opener, r"(?i)^(i can see|i see|she'?s|he'?s|she is|he is|the (picture|post|screen|image|photo) (?:is )?(?:shows|showing)|lying|wearing)\b");
rx!(seeing_lead, r"(?i)^(?:i can see|i see|i'?m seeing|i can make out|i'?m looking at)\b\s*");
rx!(screen_content, r"(?i)\b(?:post|page|likes?|comments?|caption|feed|profile|photo|picture|instagram|safari|browser|@\w+)\b");
rx!(narrator_re, r"(?i)^(?:well,?\s*)?(?:you sound like|it sounds like|that sounds like|based on (?:the sound|what you (?:said|say|just said))|from (?:the sound|what you said))\b");
pub fn is_narrator_sentence(sentence: &str) -> bool {
    is_match(narrator_re(), sentence.trim())
}

rx!(purple_re, r"(?i)\b(?:glorious thing|you glorious|baptize my (?:audio|ears)|definitely going places|(?:fantastic|emotional|feeling) roller ?coaster)\b");
pub fn is_purple_sentence(sentence: &str) -> bool {
    is_match(purple_re(), sentence)
}

rx!(filler_sentence_re, r"(?i)^(?:i'?m so (?:glad|happy|pleased)|that'?s (?:great|wonderful|amazing|lovely|nice)|how (?:wonderful|lovely|nice)|what'?s on your mind|what are you thinking|tell me more(?: about (?:that|it))?|go on(?: then)?)[.!?]?$");
pub fn is_filler_sentence(sentence: &str) -> bool {
    is_match(filler_sentence_re(), sentence.trim())
}

pub fn is_filler_only(text: &str) -> bool {
    let spans: Vec<&str> = split_sentences(text);
    !spans.is_empty()
        && spans.iter().all(|s| {
            let s = s.trim();
            is_filler_sentence(s) || is_match(bare_ack(), s)
        })
}

/// JS `text.split(/(?<=[.!?])\s+/)` — pieces keep their terminator.
fn split_sentences(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if (bytes[i] == b'.' || bytes[i] == b'!' || bytes[i] == b'?') && i + 1 < bytes.len() {
            let mut j = i + 1;
            if text[j..].starts_with(|c: char| c.is_whitespace()) {
                while j < bytes.len() && (bytes[j] as char).is_whitespace() && bytes[j] < 0x80 {
                    j += 1;
                }
                out.push(&text[start..=i]);
                start = j;
                i = j;
                continue;
            }
        }
        i += 1;
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out.into_iter().filter(|s| !s.trim().is_empty()).collect()
}

/// Speaker echo gate: should this transcript be dropped as the agent's own
/// voice leaking back through the mic? The client reports when its playback
/// last ended; a short utterance landing right after, that is a bare
/// interjection or a fragment of what she just said, is her echo ("yeah"
/// heard as "bye"). Control words and anything with real content always
/// pass — barge-in must keep working.
pub fn echo_gate(utterance: &str, recent_spoken: &str, now_ms: u64, own_audio_ended_at: u64) -> bool {
    if own_audio_ended_at == 0 || now_ms < own_audio_ended_at {
        return false;
    }
    if now_ms - own_audio_ended_at > 1200 {
        return false;
    }
    let norm = normalize(utterance);
    if norm.is_empty() {
        return false;
    }
    let words: Vec<&str> = norm.split(' ').filter(|w| !w.is_empty()).collect();
    let first = words.first().copied().unwrap_or("");
    if matches!(first, "stop" | "wait" | "no" | "cancel" | "never") || norm.starts_with("hold on") {
        return false;
    }
    if words.len() >= 4 {
        return false;
    }
    const BARE: &[&str] = &[
        "yeah", "yes", "bye", "goodbye", "hi", "hello", "hey", "ok", "okay", "mm", "mhm", "hmm", "uh",
        "uh huh", "thanks", "thank you",
    ];
    if BARE.contains(&norm.as_str()) {
        return true;
    }
    let recent = normalize(recent_spoken);
    if recent.is_empty() {
        return false;
    }
    if recent.contains(&norm) {
        return true;
    }
    let recent_set: std::collections::HashSet<&str> = recent.split(' ').filter(|w| !w.is_empty()).collect();
    words.iter().all(|w| recent_set.contains(w))
}

// Anchored reasoning openers, widened to the families small models actually
// emit ("Here's a thinking process for responding to…", "Analyze the
// Request:", "Step 1 (…)", "Formulate a Strategy", "Execute Step 1"). The
// opener may be dressed for the eye ("**Thinking Process:**", "## Thinking")
// and a bare "Thinking:" is as common as "Thinking Process"; the outline also
// grows new labels ("Execution plan", "Determine the output", "Recall
// constraints", "Refining"). Mirrors `REASONING_OPEN` in
// services/agent/src/memory/recall.ts.
rx!(
    reasoning_open,
    r"(?i)^(?:[\s>*_#-]*)(?:(?:here'?s|here is)\s+(?:a\s+|my\s+)?(?:thinking|thought|reasoning|analysis)(?:\s+process)?\b|thinking(?:\s+process\b|\s*[:：]|(?=\s*(?:\n|$)))|thought\s+process|chain\s+of\s+thought|analysis|analy[sz]e\b|reasoning|step\s+\d+\b|the\s+user\s+(?:wants|asks|said|says|is)|i\s+need\s+to|wait,|based\s+on\s+the\s+(?:conversation|context|prompt)|let\s+me\s+(?:think|check|look|analy[sz]e)|since\s+i\s+don't\s+have|however,\s+the\s+prompt|analyze\s+the\s+request|determine\s+(?:context|the\s+information|the\s+(?:output|response|action))|formulate(?:\s+(?:a\s+strategy|the|a|my))?\b|execute\s+step|execution\s+plan|initial\s+draft|self[-\s]correction|final\s+check|construct\s+the\s+output|select\s+the\s+tool|identify\s+the\b|recall\s+constraints|refining\b|final\s+(?:output|response)(?:\s+generation)?\b|final\s+polish\b)"
);

pub fn looks_like_reasoning(text: &str) -> bool {
    is_match(reasoning_open(), text.trim_start())
}

/// A whole message that is a reasoning plan document: 3+ lines that each
/// open like reasoning. One stray marker is a sentence; three is a scaffold
/// the model wrote to itself instead of answering.
fn is_plan_document(t: &str) -> bool {
    t.lines().filter(|l| looks_like_reasoning(l)).count() >= 3
}

rx!(final_mark, r"(?im)^\s*final(?:\s+(?:answer|output|response|generation|polish|draft))*\s*[:.]?\s*");
rx!(
    spoken_tail,
    r"(?s)(?:^|[.!?]\s+)((?:I can|I see|I'm|I'll|You|Okay|Sure|No,|Yes,|From |Looking |Here )[\s\S]*)$"
);

/// Paragraph split for the answer-after-scaffold fallback and the doubled-draft
/// check: blank lines separate paragraphs.
fn paragraphs(t: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let bytes = t.as_bytes();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\n' {
            let mut j = i + 1;
            while j < bytes.len() && (bytes[j] as char).is_whitespace() && bytes[j] != b'\n' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'\n' {
                let chunk = t[start..i].trim();
                if !chunk.is_empty() {
                    out.push(chunk);
                }
                start = j + 1;
                i = start;
                continue;
            }
        }
        i += 1;
    }
    let tail = t[start..].trim();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

/// A paragraph that reads like a finished spoken sentence, not more scaffold.
/// Conservative on purpose: a colon-ended heading, a list item or a plan line
/// is never the answer, so the fallback can only save real speech.
fn answer_like(p: &str) -> bool {
    if looks_like_reasoning(p) || is_plan_document(p) {
        return false;
    }
    let t = p.trim();
    if t.is_empty() || t.chars().count() > 400 || t.contains('\n') {
        return false;
    }
    if matches!(t.chars().last(), Some(':' | ';' | ',' | '-' | '–' | '—')) {
        return false;
    }
    if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("+ ") || t.starts_with("• ")
        || t.starts_with("1. ") || t.starts_with("2. ")
    {
        return false;
    }
    matches!(t.chars().last(), Some('.' | '!' | '?' | '"' | '\'' | ')' | ']'))
}

/// "A.\n\nA." → "A." — a model that printed its draft and then its final
/// answer as the same paragraph twice. Only collapses when every paragraph is
/// identical, so real repetition is untouched.
fn dedupe_draft(s: &str) -> String {
    let ps = paragraphs(s);
    if ps.len() >= 2 && ps.iter().all(|p| *p == ps[0]) {
        return ps[0].to_string();
    }
    s.to_string()
}

/// Strip a reasoning preamble from a model reply, keeping only a clearly
/// marked or clearly spoken remainder. Empty when the whole reply was
/// reasoning — the caller retries or falls back, never speaks the scaffold.
pub fn strip_reasoning(text: &str) -> String {
    dedupe_draft(&strip_reasoning_core(text))
}

fn strip_reasoning_core(text: &str) -> String {
    let t = text.trim();
    if !looks_like_reasoning(t) && !is_plan_document(t) {
        return text.to_string();
    }
    // A marked final answer is the only part meant to be spoken. The mark can
    // be a heading ("Final Output Generation:", "Final Response Generation:",
    // the draft's "Final Polish:") — all of it is the mark, not the answer.
    let mut last_mark_end: Option<usize> = None;
    for m in final_mark().find_iter(t) {
        if let Ok(m) = m {
            last_mark_end = Some(m.end());
        }
    }
    if let Some(end) = last_mark_end {
        let candidate = t[end..].trim_start_matches(|c: char| c == '-' || c == '=' || c.is_whitespace());
        if !candidate.is_empty() && !looks_like_reasoning(candidate) && !is_plan_document(candidate) {
            return candidate.to_string();
        }
    }
    // Separator-delimited sections: the last section that is neither a
    // reasoning opener nor a plan document may be the intended speech.
    let sections = split_sections(t);
    if sections.len() > 1 {
        if let Some(section) = sections.iter().rev().find(|s| !looks_like_reasoning(s) && !is_plan_document(s)) {
            return section.to_string();
        }
    }
    if let Ok(Some(caps)) = spoken_tail().captures(t) {
        let tail = caps.get(1).unwrap().as_str().trim();
        if !tail.is_empty() {
            return tail.to_string();
        }
    }
    // A thinking block followed by the real answer ("Thinking:\n\n…\n\nHere
    // it is."): the last paragraph that reads like a finished sentence.
    let ps = paragraphs(t);
    if ps.len() > 1 {
        if let Some(tail) = ps.iter().rev().find(|p| answer_like(p)) {
            return tail.to_string();
        }
    }
    String::new()
}

fn split_sections(t: &str) -> Vec<String> {
    rx!(section_sep, r"(?m)^\s*(?:-{3,}|={3,})\s*$");
    let mut out = Vec::new();
    let mut last = 0usize;
    for m in section_sep().find_iter(t) {
        let Ok(m) = m else { continue };
        let s = t[last..m.start()].trim();
        if !s.is_empty() {
            out.push(s.to_string());
        }
        last = m.end();
    }
    let tail = t[last..].trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

// Strong plan markers for the mid-stream cut: a sentence starting with one
// of these, after real speech has begun, is the model switching into its
// scaffold. Deliberately narrower than `looks_like_reasoning` — "I need
// to go" in normal speech must not truncate.
rx!(
    reasoning_cut_re,
    r"(?i)(?:^|[.!?\n]\s+)[*_#>\s]{0,6}(here'?s a thinking|here is my thinking|thinking(?:\s+process\b|\s*[:：](?:\s|$|\*)|(?=\s*(?:\n|$)))|thought process|analyze the request|determine (?:context|the (?:output|response|action)|the information)|formulate|execute step|execution plan|step\s+\d+\s*\(|initial draft|self[-\s]correction|final check|final (?:output|response)(?:\s+generation)?\b|final polish|construct the output|identify the\b|recall constraints|refining\b|the user (?:wants|asks|said|says|is asking))"
);

fn reasoning_cut_at(text: &str) -> Option<usize> {
    match reasoning_cut_re().captures(text) {
        Ok(Some(caps)) => caps.get(1).map(|g| {
            // Keep nothing of the marker's dressing ("## Thinking", "**Thinking
            // Process:**"): walk back over markdown and spaces so the cut lands
            // before them, never mid-decoration.
            let mut idx = g.start();
            let bytes = text.as_bytes();
            while idx > 0 {
                let c = bytes[idx - 1] as char;
                if matches!(c, '*' | '_' | '#' | '>' | ' ') || c == '\n' || c == '\r' || c == '\t' {
                    idx -= 1;
                } else {
                    break;
                }
            }
            idx
        }),
        _ => None,
    }
}

pub fn needs_filler_retry(
    said: &str,
    guard_saw: bool,
    step_leak: bool,
    proactive: bool,
    has_tool_calls: bool,
    already_retried: bool,
) -> bool {
    said.trim().is_empty() && guard_saw && !step_leak && !proactive && !has_tool_calls && !already_retried
}

rx!(name_ok_turn, r"(?i)\b(?:what(?:'s| is) my name|who am i|my name|do you know my name|how do i look|am i on camera|look at me|watch me)\b");

const PHRASE_REWRITES: &[(&str, &str)] = &[(
    "Got it, I'll keep that time in mind for any scheduling questions.",
    "Got it, I'll keep that time in mind.",
)];

fn escape_regex_literal(s: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        if ".*+?^${}()|[]\\".contains(ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn replace_ci(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let pat = format!("(?i){}", escape_regex_literal(needle));
    match fancy_regex::Regex::new(&pat) {
        Ok(re) => replace_all_literal(&re, haystack, replacement),
        Err(_) => haystack.to_string(),
    }
}

pub fn apply_phrase_rewrites(s: &str) -> String {
    PHRASE_REWRITES.iter().fold(s.to_string(), |acc, (from, to)| replace_ci(&acc, from, to))
}

pub struct PhraseRewriteFilter {
    carry: String,
}

impl Default for PhraseRewriteFilter {
    fn default() -> Self {
        Self { carry: String::new() }
    }
}

impl PhraseRewriteFilter {
    pub fn push(&mut self, chunk: &str) -> String {
        let mut data = std::mem::take(&mut self.carry);
        data.push_str(chunk);
        data = apply_phrase_rewrites(&data);
        let source_len = PHRASE_REWRITES.first().map(|(f, _)| js_len(f)).unwrap_or(0);
        let data_chars: Vec<char> = data.chars().collect();
        let max_check = js_len(&data).min(source_len.saturating_sub(1));
        let mut hold_len = 0usize;
        for k in (1..=max_check).rev() {
            if k > data_chars.len() {
                continue;
            }
            let tail: String = data_chars[data_chars.len() - k..].iter().collect::<String>().to_lowercase();
            let fits = PHRASE_REWRITES.iter().any(|(from, _)| {
                let from_chars: Vec<char> = from.chars().collect();
                if k > from_chars.len() {
                    return false;
                }
                let head: String = from_chars[..k].iter().collect::<String>().to_lowercase();
                head == tail
            });
            if fits {
                hold_len = k;
                break;
            }
        }
        if hold_len > 0 {
            let split = data_chars.len() - hold_len;
            self.carry = data_chars[split..].iter().collect();
            data = data_chars[..split].iter().collect();
        }
        data
    }

    pub fn flush(&mut self) -> String {
        std::mem::take(&mut self.carry)
    }
}

/// Chat-template tokens a model must never be heard saying. The first one
/// ends the turn's real speech: everything after it is the model inventing
/// the next turn (`<|im_end|>` then a fake `<|im_start|>user …`).
const TEMPLATE_TOKENS: &[&str] = &[
    "<|im_start|>",
    "<|im_end|>",
    "<|endoftext|>",
    "<|eot_id|>",
    "</s>",
    "<|user|>",
    "<|assistant|>",
    "{{user}}",
    "{{char}}",
    "[INST]",
    "[/INST]",
];

/// Stateless form: truncate at the first leaked template token.
pub fn strip_template_tokens(s: &str) -> String {
    match TEMPLATE_TOKENS.iter().filter_map(|t| s.find(t)).min() {
        Some(idx) => s[..idx].to_string(),
        None => s.to_string(),
    }
}

/// Streaming form: a token can split across chunks (`<|im_` then `end|>`),
/// so a trailing partial token is held back instead of spoken, and once a
/// complete token lands the rest of the step is dropped until reset.
pub struct TemplateTokenFilter {
    carry: String,
    cut: bool,
}

impl Default for TemplateTokenFilter {
    fn default() -> Self {
        Self { carry: String::new(), cut: false }
    }
}

impl TemplateTokenFilter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> String {
        if self.cut {
            return String::new();
        }
        let mut data = std::mem::take(&mut self.carry);
        data.push_str(chunk);
        if let Some(idx) = TEMPLATE_TOKENS.iter().filter_map(|t| data.find(t)).min() {
            self.cut = true;
            return data[..idx].to_string();
        }
        // Hold the longest trailing suffix that could still grow into a token.
        // Only char boundaries are candidates: slicing mid-char (e.g. inside
        // an em dash) panics, and a panic here aborts the whole agent.
        let mut hold = 0usize;
        for tok in TEMPLATE_TOKENS {
            let max = tok.len().saturating_sub(1).min(data.len());
            for k in (1..=max).rev() {
                let start = data.len() - k;
                if !data.is_char_boundary(start) {
                    continue;
                }
                if tok.starts_with(&data[start..]) {
                    if k > hold {
                        hold = k;
                    }
                    break;
                }
            }
        }
        if hold > 0 {
            self.carry = data[data.len() - hold..].to_string();
            data.truncate(data.len() - hold);
        }
        data
    }

    /// End of step: a held fragment is an incomplete token — debris, dropped.
    pub fn flush(&mut self) -> String {
        self.carry.clear();
        String::new()
    }

    pub fn reset(&mut self) {
        self.carry.clear();
        self.cut = false;
    }

    pub fn is_cut(&self) -> bool {
        self.cut
    }
}

pub struct ReplyGuard {
    opts: GuardOpts,
    prefix_done: bool,
    prefix_buf: String,
    spoken: String,
    sentences: usize,
    cut: bool,
    pending: String,
    mood_sent: bool,
    phrase_filter: PhraseRewriteFilter,
    template_filter: TemplateTokenFilter,
    /// Repetition runaway state: the last word (lowercased) and how many
    /// times in a row it has been spoken this step.
    run_word: String,
    run_len: usize,
    /// A reasoning scaffold started mid-reply: the rest of this step is
    /// dropped (reset at endStep), speech before the marker stands.
    reasoning_cut: bool,
    moods: Vec<String>,
    /// The last few sentences spoken this turn, to drop an exact repeated copy.
    recent_spoken: Vec<String>,
}

struct Span {
    text: String,
    start: usize,
}

rx!(span_re, r"[^.!?\n]+(?:[.!?]+)?");
rx!(span_q_re, r#"[^.!?\n]+(?:[.!?]+["”']?)?"#);

fn spans_of(t: &str, with_quote: bool) -> Vec<Span> {
    let re = if with_quote { span_q_re() } else { span_re() };
    let mut out = Vec::new();
    for m in re.find_iter(t) {
        let Ok(m) = m else { continue };
        if m.end() == m.start() {
            continue;
        }
        out.push(Span { text: m.as_str().to_string(), start: m.start() });
    }
    let _ = js_slice;
    out
}

impl ReplyGuard {
    pub fn new(opts: GuardOpts) -> Self {
        Self {
            opts,
            prefix_done: false,
            prefix_buf: String::new(),
            spoken: String::new(),
            sentences: 0,
            cut: false,
            pending: String::new(),
            mood_sent: false,
            phrase_filter: PhraseRewriteFilter::default(),
            template_filter: TemplateTokenFilter::default(),
            run_word: String::new(),
            run_len: 0,
            reasoning_cut: false,
            moods: Vec::new(),
            recent_spoken: Vec::new(),
        }
    }

    pub fn said(&self) -> String {
        self.spoken.clone()
    }

    pub fn drain_moods(&mut self) -> Vec<String> {
        std::mem::take(&mut self.moods)
    }

    pub fn push(&mut self, chunk: &str) -> String {
        if self.cut {
            return String::new();
        }
        let mut text = self.phrase_filter.push(chunk);
        text = self.template_filter.push(&text);
        if self.template_filter.is_cut() && text.is_empty() {
            return String::new();
        }
        if self.reasoning_cut {
            return String::new();
        }
        if let Some(idx) = reasoning_cut_at(&text) {
            self.reasoning_cut = true;
            text.truncate(idx);
            if text.is_empty() {
                return String::new();
            }
        }
        if !self.prefix_done {
            self.prefix_buf.push_str(&text);
            match self.decide_prefix(&self.prefix_buf.clone(), false) {
                None => return String::new(),
                Some(decided) => {
                    self.prefix_done = true;
                    self.prefix_buf.clear();
                    text = decided;
                }
            }
        }
        let collapsed = collapse_repeat(&text);
        self.budget(&collapsed)
    }

    pub fn end_step(&mut self) -> String {
        let mut out = String::new();
        let held = self.phrase_filter.flush();
        if !held.is_empty() {
            let mut cleaned = self.template_filter.push(&held);
            if let Some(idx) = reasoning_cut_at(&cleaned) {
                self.reasoning_cut = true;
                cleaned.truncate(idx);
            }
            if !cleaned.is_empty() {
                let c = collapse_repeat(&cleaned);
                out.push_str(&self.budget(&c));
            }
        }
        let _ = self.template_filter.flush();
        if !self.prefix_done && !self.prefix_buf.is_empty() {
            if let Some(decided) = self.decide_prefix(&self.prefix_buf.clone(), true) {
                self.prefix_done = true;
                self.prefix_buf.clear();
                let c = collapse_repeat(&decided);
                out.push_str(&self.budget(&c));
            }
        }
        if !self.pending.trim().is_empty() {
            out.push_str(&self.flush_sentence());
        }
        self.pending.clear();
        self.sentences = 0;
        self.cut = false;
        self.mood_sent = false;
        self.prefix_done = false;
        self.template_filter.reset();
        self.run_word.clear();
        self.run_len = 0;
        self.reasoning_cut = false;
        out
    }

    pub fn end_turn(&mut self) -> Vec<String> {
        let key = opener_key(&self.spoken);
        if !key.is_empty() {
            self.opts.openers.push(key);
            if self.opts.openers.len() > OPENERS_KEPT {
                let excess = self.opts.openers.len() - OPENERS_KEPT;
                self.opts.openers.drain(..excess);
            }
        }
        self.recent_spoken.clear();
        self.opts.openers.clone()
    }

    fn decide_prefix(&mut self, buf: &str, force: bool) -> Option<String> {
        let mut t = buf.to_string();
        if let Ok(Some(caps)) = mood_tag().captures(&t) {
            if !self.mood_sent {
                self.mood_sent = true;
                self.moods.push(caps.get(1).unwrap().as_str().to_lowercase());
            }
            t = t[caps.get(0).unwrap().end()..].to_string();
        } else if !force && is_match(mood_maybe(), &t) && js_len(&t) < 16 {
            return None;
        }
        if let Ok(Some(m)) = stage_re().find(&t) {
            t = t[m.end()..].to_string();
        } else if !force && t.trim_start().starts_with('(') && js_len(&t) < 200 {
            return None;
        }

        let asked_time = asks_for_time(&self.opts.user_text);
        if !asked_time {
            let mut stripped = false;
            for re in [clock_prefix1(), clock_prefix2()] {
                if let Ok(Some(m)) = re.find(&t) {
                    t = t[m.end()..].to_string();
                    stripped = true;
                    break;
                }
            }
            if !stripped && !force && !t.contains(['.', '!', '?', '\n']) {
                let trimmed = t.trim();
                if is_match(clock_maybe(), trimmed) && js_len(&t) < 90 {
                    return None;
                }
            }
        }
        let meta = self.strip_meta_lead(&t, force)?;
        t = replace_all_literal(clock_meta(), &meta, "");

        let repeated = self.drop_repeated_lead(&t, force)?;
        t = repeated;

        if is_match(disclaimer_re(), &t) {
            // JS: replace first match only.
            let (head, tail) = match disclaimer_re().find(&t) {
                Ok(Some(m)) => (t[..m.start()].to_string(), t[m.end()..].to_string()),
                _ => (t.clone(), String::new()),
            };
            t = format!("I don't have feelings like you do. {head}{tail}");
        } else if !force
            && !t.contains(['.', '!', '?', '\n'])
            && (is_match(disclaimer_maybe(), t.trim()) || is_match(ai_maybe(), t.trim()))
        {
            return None;
        }

        let words: Vec<&str> = t.trim_start().split_whitespace().collect();
        if words.len() < 4 && !force && !t.contains(['.', '!', '?']) {
            return None;
        }
        let key = opener_key(&t);
        if !key.is_empty() && key != "i see" && self.opts.openers.iter().any(|o| o == &key) {
            let rest = strip_lead_punct(&words.get(3..).unwrap_or(&[]).join(" "));
            t = if js_len(&rest) >= 3 {
                capitalize_first(&rest)
            } else {
                "Right. ".to_string()
            };
        } else {
            let first = words.first().copied().unwrap_or("");
            let first_norm = normalize(first);
            let recent_firsts: Vec<String> = self
                .opts
                .openers
                .iter()
                .rev()
                .take(3)
                .map(|k| k.split(' ').next().unwrap_or("").to_string())
                .collect();
            if ["well", "so", "right", "yeah", "yes", "oh", "and", "honestly"].contains(&first_norm.as_str())
                && recent_firsts.iter().any(|f| f == &first_norm)
            {
                let rest = strip_lead_punct(&words.get(1..).unwrap_or(&[]).join(" "));
                if js_len(&rest) >= 3 {
                    t = capitalize_first(&rest);
                }
            }
        }
        t = self.cap_owner_name(&t);
        Some(t)
    }

    fn sees_owner(&self) -> bool {
        self.opts
            .live_sources
            .as_ref()
            .map_or(false, |v| v.iter().any(|s| s == "camera" || s == "screen"))
    }

    fn cap_owner_name(&self, t: &str) -> String {
        let name = match self.opts.owner_name.as_deref().map(str::trim) {
            Some(n) if !n.is_empty() => n.to_string(),
            _ => return t.to_string(),
        };
        // With the camera or screen live every name is rewritten to "you"
        // per sentence, so leave the names for that instead of dropping a
        // repeated one and leaving broken grammar behind.
        if self.sees_owner() && !is_match(name_ok_turn(), &self.opts.user_text) {
            return t.to_string();
        }
        let drop_all = self.opts.owner_name_recently && !is_match(name_ok_turn(), &self.opts.user_text);
        let pat = format!(r"(?i)(?:,\s*)?\b{}\b(?:\s*,)?\s*", escape_regex_literal(&name));
        let re = match fancy_regex::Regex::new(&pat) {
            Ok(r) => r,
            Err(_) => return t.to_string(),
        };
        let mut seen = 0usize;
        let mut removed_at_start = false;
        let mut out = String::with_capacity(t.len());
        let mut last = 0usize;
        for m in re.find_iter(t) {
            let Ok(m) = m else { continue };
            seen += 1;
            if drop_all || seen > 1 {
                if t[..m.start()].trim().is_empty() {
                    removed_at_start = true;
                }
                let before = t[..m.start()].chars().last().unwrap_or(' ');
                let after = t[m.end()..].chars().next().unwrap_or(' ');
                out.push_str(&t[last..m.start()]);
                if is_word_char(before) && is_word_char(after) {
                    out.push(' ');
                }
                last = m.end();
            } else {
                out.push_str(&t[last..m.end()]);
                last = m.end();
            }
        }
        out.push_str(&t[last..]);
        // JS: .replace(/\s{2,}/g, " ").replace(/^\s*,\s*/, "")
        let cleaned = collapse_spaces(&out);
        let cleaned = {
            let s = cleaned.trim_start();
            match s.strip_prefix(',') {
                Some(rest) => rest.trim_start().to_string(),
                None => cleaned.trim_start().to_string(),
            }
        };
        if removed_at_start {
            capitalize_first(&cleaned)
        } else {
            cleaned
        }
    }

    fn strip_meta_lead(&self, t: &str, force: bool) -> Option<String> {
        let spans = spans_of(t, false);
        if spans.is_empty() {
            return Some(t.to_string());
        }
        if !force {
            let last = spans.last().unwrap();
            if !last.text.contains(['.', '!', '?'])
                && (is_match(meta_maybe(), &last.text) || is_match(bare_ack(), last.text.trim()))
            {
                return None;
            }
        }
        let mut drop = 0usize;
        while drop < spans.len() {
            let s = spans[drop].text.trim();
            if is_meta_sentence(s) {
                drop += 1;
                continue;
            }
            if is_match(bare_ack(), s)
                && spans.get(drop + 1).map_or(false, |n| is_meta_sentence(n.text.trim()))
            {
                drop += 1;
                continue;
            }
            break;
        }
        if drop == 0 {
            return Some(t.to_string());
        }
        if drop >= spans.len() {
            return if force { Some(String::new()) } else { None };
        }
        let rest = t[spans[drop].start..].trim_start().to_string();
        if rest.trim().is_empty() && !force {
            return None;
        }
        Some(rest)
    }

    fn drop_repeated_lead(&self, t: &str, force: bool) -> Option<String> {
        let spans = spans_of(t, true);
        if spans.is_empty() {
            return Some(t.to_string());
        }
        let reactive = self.opts.repair || is_match(reactive_user(), &self.opts.user_text);
        let mut drop = 0usize;
        let mut cascade = 0i32;
        while drop < spans.len() {
            let s = spans[drop].text.trim().to_string();
            if let Some(sources) = &self.opts.live_sources {
                if unseen_claim(&s, sources) {
                    drop += 1;
                    cascade = 2;
                    continue;
                }
            }
            if cascade > 0 && is_match(screen_content(), &s) {
                drop += 1;
                cascade -= 1;
                continue;
            }
            cascade = 0;
            if is_narrator_sentence(&s) || is_purple_sentence(&s) {
                drop += 1;
                continue;
            }
            if let Some(recent_texts) = &self.opts.recent_texts {
                if is_fabricated_quote(&s, recent_texts, &self.opts.user_text) {
                    drop += 1;
                    continue;
                }
            }
            if self.opts.scene && is_filler_sentence(&s) {
                if drop < spans.len() - 1 {
                    drop += 1;
                    continue;
                }
                return if force { Some(String::new()) } else { None };
            }
            let dup = self.opts.recent_sentences.iter().any(|r| same_sentence(&s, r));
            let seeing_repeat = is_match(seeing_lead(), &s)
                && self.opts.openers.iter().rev().take(3).any(|o| o == "i see");
            let narrate_first = (reactive || seeing_repeat)
                && is_match(description_opener(), &s)
                && drop < spans.len() - 1;
            let next = spans.get(drop + 1).map(|n| n.text.trim().to_string()).unwrap_or_default();
            let ack_dup = !next.is_empty() && is_match(bare_ack(), &s) && first_word(&next) == first_word(&s);
            let stutter = !next.is_empty() && same_short_sentence(&s, &next);
            if dup || narrate_first || ack_dup || stutter {
                drop += 1;
                continue;
            }
            break;
        }
        if drop == 0 {
            return Some(t.to_string());
        }
        if drop >= spans.len() {
            return if force { Some(String::new()) } else { None };
        }
        Some(t[spans[drop].start..].trim_start().to_string())
    }

    /// Repetition runaway: the same word over and over ("yeah, yeah, yeah…"
    /// ×70) is a loop, not speech. Keep the first three, drop the rest, and
    /// at eight in a row cut the step. State spans chunks within a step;
    /// sentence terminators reset the run. Returns (cleaned, hit_limit).
    fn apply_runaway(&mut self, s: &str) -> (String, bool) {
        let mut out = String::with_capacity(s.len());
        let mut sep = String::new();
        let mut chars = s.char_indices().peekable();
        while let Some((i, ch)) = chars.next() {
            if ch.is_alphanumeric() || ch == '\'' {
                let start = i;
                let mut end = i + ch.len_utf8();
                while let Some(&(j, c2)) = chars.peek() {
                    if c2.is_alphanumeric() || c2 == '\'' {
                        end = j + c2.len_utf8();
                        chars.next();
                    } else {
                        break;
                    }
                }
                let word = &s[start..end];
                let lw = word.to_lowercase();
                if !self.run_word.is_empty() && lw == self.run_word {
                    self.run_len += 1;
                } else {
                    self.run_word = lw;
                    self.run_len = 1;
                }
                if self.run_len <= 3 {
                    out.push_str(&sep);
                    out.push_str(word);
                } else if self.run_len >= 8 {
                    return (out, true);
                }
                sep.clear();
            } else {
                sep.push(ch);
                if matches!(ch, '.' | '!' | '?' | '\n') {
                    self.run_word.clear();
                    self.run_len = 0;
                }
            }
        }
        if self.run_len <= 3 {
            out.push_str(&sep);
        }
        (out, false)
    }

    fn budget(&mut self, s: &str) -> String {
        if s.is_empty() || self.cut {
            return String::new();
        }
        let (cleaned, hit_limit) = self.apply_runaway(s);
        let max = self
            .opts
            .max_sentences
            .unwrap_or(if asks_for_detail(&self.opts.user_text) { LONG } else { SHORT });
        let mut out = String::new();
        for ch in cleaned.chars() {
            if self.cut {
                break;
            }
            if self.sentences >= max {
                self.cut = true;
                break;
            }
            self.pending.push(ch);
            if is_sentence_end(&self.pending) {
                out.push_str(&self.flush_sentence());
                if self.sentences >= max {
                    self.cut = true;
                }
            }
        }
        if hit_limit {
            self.cut = true;
        }
        out
    }

    fn flush_sentence(&mut self) -> String {
        let full = std::mem::take(&mut self.pending);
        let trail_len = full.len() - full.trim_end().len();
        let trail = full[full.len() - trail_len..].to_string();
        let core = &full[..full.len() - trail_len];
        let sentence = self.scrub_self_stage(&self.second_person(core));
        self.pending = trail;
        // A model that prints its draft and then its answer says the same
        // sentence twice, word for word. Real speech never repeats a whole
        // sentence exactly, so a copy of one spoken moments ago is dropped.
        if is_identity_disclaimer(&sentence) {
            return String::new();
        }
        if sentence.trim().chars().count() > 12
            && self.recent_spoken.iter().any(|s| same_sentence(s, &sentence))
        {
            return String::new();
        }
        self.recent_spoken.push(sentence.clone());
        if self.recent_spoken.len() > 6 {
            self.recent_spoken.remove(0);
        }
        self.sentences += 1;
        self.spoken.push_str(&sentence);
        sentence
    }

    // Persona read-back mid-sentence (mirror of the TS scrubSelfStage): a
    // parenthetical describing the speaker's own voice is a stage direction,
    // dropped anywhere; a first-person sentence naming the speaker in the
    // third person ("glad you want to speak with Maria", said by Maria) says
    // "me" instead. The host naming a guest is untouched: the pattern needs
    // the SPEAKER's own name.
    fn scrub_self_stage(&self, sentence: &str) -> String {
        let mut out = replace_all_literal(voice_stage(), sentence, "");
        if let Some(name) = self
            .opts
            .speaker_name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
        {
            // "ask Carlton" in Carlton's own mouth is still third person:
            // the speaker asking to be asked says "ask me", first person or not.
            let rewrite = |text: &str, pat: String, suffix: &str| -> String {
                let Ok(re) = fancy_regex::Regex::new(&pat) else { return text.to_string() };
                let mut rewritten = String::with_capacity(text.len());
                let mut last = 0usize;
                for caps in re.captures_iter(text) {
                    let Ok(caps) = caps else { continue };
                    let m = caps.get(0).unwrap();
                    let verb = caps.get(1).unwrap().as_str();
                    rewritten.push_str(&text[last..m.start()]);
                    rewritten.push_str(verb);
                    rewritten.push_str(suffix);
                    last = m.end();
                }
                rewritten.push_str(&text[last..]);
                rewritten
            };
            let esc = escape_regex_literal(name);
            out = rewrite(&out, format!(r"(?i)\b(ask|tell) {}\b", esc), " me");
            let first_person = out
                .split(|c: char| !(c.is_alphanumeric() || c == '\''))
                .any(|w| matches!(w.to_lowercase().as_str(), "i" | "i'm" | "i've" | "my" | "me"));
            if first_person {
                out = rewrite(&out, format!(r"(?i)\b(speak|talk|chat) with {}\b", esc), " with me");
            }
        }
        let cleaned = collapse_spaces(&out);
        // Keep the stream's separator space (flush_sentence splits it off as
        // the trail): a scrubbed sentence head must not eat the join.
        let lead = if sentence.starts_with(char::is_whitespace) { " " } else { "" };
        let cleaned = cleaned.trim_start();
        let mut res = String::from(lead);
        res.reserve(cleaned.len());
        let mut it = cleaned.chars().peekable();
        while let Some(c) = it.next() {
            if c == ' ' && matches!(it.peek(), Some('.' | '!' | '?' | ',')) {
                continue;
            }
            res.push(c);
        }
        res
    }

    fn second_person(&self, sentence: &str) -> String {
        if !self.sees_owner() || is_match(name_ok_turn(), &self.opts.user_text) {
            return sentence.to_string();
        }
        to_second_person(sentence, self.opts.owner_name.as_deref())
    }
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn collapse_spaces(s: &str) -> String {
    // JS /\s{2,}/g → " ": only runs of 2+ whitespace collapse; a single
    // whitespace char (even a newline) survives untouched.
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i].is_whitespace() {
            let mut j = i;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j - i >= 2 {
                out.push(' ');
            } else {
                out.push(chars[i]);
            }
            i = j;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn strip_lead_punct(s: &str) -> String {
    let trimmed = s.trim_start();
    let stripped = trimmed.trim_start_matches(|c: char| "-–—,:;.!?".contains(c));
    stripped.trim_start().to_string()
}

fn capitalize_first(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(openers: Vec<String>) -> GuardOpts {
        GuardOpts {
            openers,
            user_text: "hi".to_string(),
            recent_sentences: vec![],
            recent_texts: None,
            repair: false,
            max_sentences: None,
            live_sources: None,
            scene: false,
            owner_name: None,
            owner_name_recently: false,
            speaker_name: None,
        }
    }

    #[test]
    fn short_repeated_opener_does_not_panic() {
        // A one-word opener recorded from a short reply, then repeated:
        // decide_prefix slices past the opener words — JS slice() tolerates
        // short arrays, Rust indexing must use get().
        let mut g = ReplyGuard::new(opts(vec!["yeah".to_string()]));
        let _ = g.push("Yeah.");
        let _ = g.end_step();
        let mut g = ReplyGuard::new(opts(vec!["right".to_string()]));
        let _ = g.push("Right.");
        let _ = g.end_step();
    }

    #[test]
    fn mid_reply_voice_stage_and_self_name_are_scrubbed() {
        // Maria's greeting, seen in a call: a stage direction about her own
        // voice mid-reply, and herself named in the third person.
        let mut o = opts(vec![]);
        o.speaker_name = Some("Maria".to_string());
        let mut g = ReplyGuard::new(o);
        let said = format!(
            "{}{}",
            g.push("I'm so glad you want to speak with Maria. (Maria's voice is warm and quick) Oh, George, hello."),
            g.end_step()
        );
        assert_eq!(said.trim(), "I'm so glad you want to speak with me. Oh, George, hello.");
        // The host naming a guest in the third person stands untouched.
        let mut o = opts(vec![]);
        o.speaker_name = Some("Alice".to_string());
        let mut g = ReplyGuard::new(o);
        let said = format!(
            "{}{}",
            g.push("I'm so glad you want to speak with Maria. She is ready when you are."),
            g.end_step()
        );
        assert!(said.contains("speak with Maria"), "{said}");
        // Seen in a call: Carlton stepped outside his own skin — "What do
        // you want to ask Carlton about?" — said BY Carlton.
        let mut o = opts(vec![]);
        o.speaker_name = Some("Carlton".to_string());
        let mut g = ReplyGuard::new(o);
        let said = format!(
            "{}{}",
            g.push("Yeah, I can do that. What do you want to ask Carlton about?"),
            g.end_step()
        );
        assert_eq!(said.trim(), "Yeah, I can do that. What do you want to ask me about?");
        // The host naming a guest stands.
        let mut o = opts(vec![]);
        o.speaker_name = Some("Alice".to_string());
        let mut g = ReplyGuard::new(o);
        let said = format!("{}{}", g.push("Ask Carlton about prices."), g.end_step());
        assert_eq!(said.trim(), "Ask Carlton about prices.");
    }

    #[test]
    fn template_tokens_truncate_and_hold_partials() {
        assert_eq!(strip_template_tokens("Hello.<|im_end|>invented"), "Hello.");
        assert_eq!(strip_template_tokens("plain"), "plain");
        let mut f = TemplateTokenFilter::new();
        assert_eq!(f.push("Hello friend.<|im_"), "Hello friend.");
        assert_eq!(f.push("end|>invented"), "");
        assert!(f.is_cut());
        assert_eq!(f.push("more"), "");
        f.reset();
        assert_eq!(f.push("clean now"), "clean now");
        // A trailing partial at flush is debris, never spoken.
        let mut f2 = TemplateTokenFilter::new();
        assert_eq!(f2.push("Hello<|im_"), "Hello");
        assert_eq!(f2.flush(), "");
    }

    #[test]
    fn template_holdback_survives_multibyte_tail() {
        // Regression: slicing the holdback suffix at arbitrary byte offsets
        // panicked inside an em dash (bytes 1..4) and aborted the agent.
        let mut f = TemplateTokenFilter::new();
        assert_eq!(f.push("Hello —<|im_"), "Hello —");
        assert_eq!(f.push("end|>junk"), "");
        let mut f2 = TemplateTokenFilter::new();
        assert_eq!(f2.push("Wait — yes"), "Wait — yes");
    }

    #[test]
    fn runaway_repeats_collapse_and_cut() {
        let mut g = ReplyGuard::new(opts(vec![]));
        let mut out = String::new();
        for _ in 0..30 {
            out.push_str(&g.push("yeah, "));
        }
        out.push_str(&g.end_step());
        let count = out.to_lowercase().matches("yeah").count();
        assert!(count <= 3, "yeah spoken {count} times: {out:?}");
        // A normal repeated word across a sentence boundary is untouched.
        let mut g = ReplyGuard::new(opts(vec![]));
        let out = g.push("Yes. Yes we can. Yes indeed it works fine today.");
        assert!(out.contains("Yes"));
    }

    #[test]
    fn a_claimed_roster_change_with_no_tool_is_caught() {
        for said in [
            "So Carlton is officially brought on the call.",
            "I already did add him to the roster!",
            "He's on the call now.",
            "Carlton joined the call.",
            "I'll bring Carlton on.",
            "I can add him to the call.",
        ] {
            assert!(claims_unbacked_action(said), "should be a claim: {said}");
        }
        assert!(!claims_unbacked_action("Want me to bring anyone else on?"));
        assert!(!claims_unbacked_action("We're talking about Carlton."));
        assert!(!claims_unbacked_action("I'll add that to my notes."));
        assert!(!claims_unbacked_action("Let me put it another way."));
        assert!(!claims_unbacked_action("I can bring that up later."));
        for asked in ["Bring Carlton on.", "add him to the call", "kick Carlton off the call"] {
            assert!(looks_like_request(asked), "should be a request: {asked}");
        }
    }

    #[test]
    fn reasoning_leaks_are_stripped_or_cut() {
        assert!(looks_like_reasoning("Here's a thinking process for responding to \"who is Alva?\":"));
        assert!(looks_like_reasoning("Analyze the Request:"));
        assert!(looks_like_reasoning("Step 1 (Initial Reaction):"));
        assert!(!looks_like_reasoning("Let me get that for you."));
        assert!(!looks_like_reasoning("Hello there friend."));

        // Whole plan document: nothing to speak.
        let plan = "Here's a thinking process:\nAnalyze the Request: x\nDetermine Context: y\nFormulate a Strategy: z\nExecute Step 1 now";
        assert_eq!(strip_reasoning(plan), "");
        // Marked final answer survives.
        assert_eq!(
            strip_reasoning("Analyze the Request: x\nFinal answer: She is on your screen."),
            "She is on your screen."
        );
        // Ordinary speech untouched.
        assert_eq!(strip_reasoning("Hello there friend."), "Hello there friend.");

        // Mid-reply scaffold after real speech: speech stands, scaffold cut.
        let mut g = ReplyGuard::new(opts(vec![]));
        let out = g.push("Nice to talk to you. Here's a thinking process for responding: Analyze the Request now")
            + &g.end_step();
        assert!(out.contains("Nice to talk to you."), "out: {out:?}");
        assert!(!out.contains("thinking process"), "out: {out:?}");
        assert!(!out.contains("Analyze"), "out: {out:?}");
    }

    #[test]
    fn dressed_openers_signoffs_and_the_doubled_draft_are_caught() {
        // The shapes a real leak arrived in: markdown-dressed headers, a bare
        // "Thinking:", and the later outline labels.
        for text in [
            "**Thinking Process:**\n\nAnalyze the request.",
            "## Thinking\n\nAnalyze the request.",
            "Thinking:\n\nAnalyze the user's request.",
            "Execution plan:\n\nSay something in character.",
            "Identify the request: George asks.\n\nDetermine the output.",
            "Recall constraints: no visuals.\n\nFinal Polish: Sure thing.",
        ] {
            assert!(looks_like_reasoning(text), "should be reasoning: {text:?}");
        }
        // Plain speech that opens with the verb is not a scaffold.
        assert!(!looks_like_reasoning("Thinking about it, I think that works."));
        assert_eq!(strip_reasoning("Thinking about it, I think that works."), "Thinking about it, I think that works.");

        // Sign-off heading: the heading is the mark, the line after it is the answer.
        assert_eq!(
            strip_reasoning("Thinking Process:\n\nAnalyze the Request: x.\n\nFinal Output Generation:\n\nGot it. I won't try to describe what I don't see."),
            "Got it. I won't try to describe what I don't see."
        );
        assert_eq!(
            strip_reasoning("Execution plan:\n\nSay something in character.\n\nFinal Response Generation: Here is your price."),
            "Here is your price."
        );
        // The same paragraph twice collapses to one.
        let dbl = "Got it. I won't try to describe what I don't see.\n\nGot it. I won't try to describe what I don't see.";
        assert_eq!(strip_reasoning(dbl), "Got it. I won't try to describe what I don't see.");

        // The streaming guard cuts every leaking opener at once.
        for text in [
            "Execution plan:\n\nSay something in character.",
            "Identify the request: George asks.\n\nDetermine the output.",
            "## Thinking\n\nAnalyze the request.",
        ] {
            let mut g = ReplyGuard::new(opts(vec![]));
            let out = g.push(text) + &g.end_step();
            assert_eq!(out.trim(), "", "leaked: {out:?} from {text:?}");
        }
    }

    #[test]
    fn echo_gate_drops_short_echoes_only() {
        let recent = "Hello there friend";
        let t = 100_000u64;
        // No playback timestamp / stale playback: never drop.
        assert!(!echo_gate("yeah", recent, t, 0));
        assert!(!echo_gate("yeah", recent, t, t - 5_000));
        // Bare interjection right after her voice ended: echo.
        assert!(echo_gate("yeah", recent, t, t - 300));
        assert!(echo_gate("Bye.", recent, t, t - 800));
        // A fragment of what she just said.
        assert!(echo_gate("hello there", recent, t, t - 300));
        assert!(echo_gate("there friend", recent, t, t - 300));
        // Control words and real content always pass.
        assert!(!echo_gate("stop", recent, t, t - 300));
        assert!(!echo_gate("wait a moment please", recent, t, t - 300));
        assert!(!echo_gate("no that is wrong because reasons", recent, t, t - 300));
        assert!(!echo_gate("what is the capital of France", recent, t, t - 300));
        // Unrelated short words pass.
        assert!(!echo_gate("banana", recent, t, t - 300));
    }

    #[test]
    fn sentence_end_abbrev_guard_handles_leading_dot() {
        assert!(is_sentence_end("Hello. "));
        assert!(!is_sentence_end("Mr. "));
        assert!(is_sentence_end(". "));
        assert!(!is_sentence_end("Hello "));
        assert!(is_sentence_end("Wait... "));
    }
}

fn is_sentence_end(pending: &str) -> bool {
    let mut chars: Vec<char> = pending.chars().collect();
    if chars.last().map_or(true, |c| !c.is_whitespace()) {
        return false;
    }
    chars.pop(); // the trailing whitespace
    let mut idx = chars.len();
    if idx > 0 && matches!(chars[idx - 1], '"' | '”' | '\'') {
        idx -= 1;
    }
    if idx == 0 || !matches!(chars[idx - 1], '.' | '!' | '?') {
        return false;
    }
    if chars[idx - 1] == '.' {
        // Abbreviation guard: /\b(?:mr|mrs|ms|dr|st|vs|etc)\.\s$/i
        let word_rev: Vec<char> = chars[..idx - 1]
            .iter()
            .rev()
            .take_while(|c| c.is_alphabetic())
            .copied()
            .collect();
        let word: String = word_rev.iter().rev().collect::<String>().to_lowercase();
        let word_len = word_rev.len();
        let before_ok = {
            let dot = idx - 1;
            dot >= word_len && (dot == word_len || !is_word_char(chars[dot - word_len - 1]))
        };
        if ["mr", "mrs", "ms", "dr", "st", "vs", "etc"].contains(&word.as_str()) && before_ok {
            return false;
        }
    }
    true
}
