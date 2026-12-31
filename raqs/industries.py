"""Industry labels in the product's language. Data sources give the CSRC classification of listed companies (2012
guidelines) as a division code and its Chinese name, such as "C31黑色金属冶炼和压延加工业"; what a reader sees is the
division's English name with its code. A label without a known division code is shown as the source gave it."""

from __future__ import annotations

import re

CSRC_DIVISIONS = {
    "A01": "Agriculture", "A02": "Forestry", "A03": "Animal husbandry", "A04": "Fishery", "A05": "Agricultural support services",
    "B06": "Coal mining and washing", "B07": "Oil and gas extraction", "B08": "Ferrous metal ore mining", "B09": "Non-ferrous metal ore mining",
    "B10": "Non-metallic mineral mining", "B11": "Mining support services", "B12": "Other mining",
    "C13": "Agricultural and sideline food processing", "C14": "Food manufacturing", "C15": "Beverages, wine and refined tea",
    "C16": "Tobacco", "C17": "Textiles", "C18": "Apparel", "C19": "Leather, fur and footwear", "C20": "Wood processing",
    "C21": "Furniture", "C22": "Paper and paper products", "C23": "Printing and recorded media", "C24": "Culture, education, sports and leisure goods",
    "C25": "Petroleum processing, coking and nuclear fuel", "C26": "Chemical raw materials and products", "C27": "Pharmaceuticals",
    "C28": "Chemical fibers", "C29": "Rubber and plastic products", "C30": "Non-metallic mineral products",
    "C31": "Ferrous metal smelting and rolling", "C32": "Non-ferrous metal smelting and rolling", "C33": "Metal products",
    "C34": "General-purpose equipment", "C35": "Special-purpose equipment", "C36": "Automobiles",
    "C37": "Railway, ship, aerospace and other transport equipment", "C38": "Electrical machinery and equipment",
    "C39": "Computers, communication and other electronic equipment", "C40": "Instruments and meters", "C41": "Other manufacturing",
    "C42": "Waste resource recycling", "C43": "Metal products, machinery and equipment repair",
    "D44": "Electricity and heat supply", "D45": "Gas supply", "D46": "Water supply",
    "E47": "Building construction", "E48": "Civil engineering", "E49": "Building installation", "E50": "Building decoration",
    "F51": "Wholesale", "F52": "Retail",
    "G53": "Railway transport", "G54": "Road transport", "G55": "Water transport", "G56": "Air transport", "G57": "Pipeline transport",
    "G58": "Handling and transport agency", "G59": "Warehousing", "G60": "Postal services",
    "H61": "Accommodation", "H62": "Catering",
    "I63": "Telecommunications, broadcasting and satellite transmission", "I64": "Internet and related services", "I65": "Software and IT services",
    "J66": "Banking", "J67": "Capital markets", "J68": "Insurance", "J69": "Other financial services",
    "K70": "Real estate",
    "L71": "Leasing", "L72": "Business services",
    "M73": "Research and experimental development", "M74": "Professional technical services", "M75": "Technology promotion and application",
    "N76": "Water conservancy management", "N77": "Ecological protection and environmental management", "N78": "Public facilities management",
    "O79": "Resident services", "O80": "Repair of motor vehicles, electronics and household goods", "O81": "Other services",
    "P82": "Education",
    "Q83": "Health care", "Q84": "Social work",
    "R85": "News and publishing", "R86": "Radio, television, film and recording", "R87": "Culture and arts", "R88": "Sports", "R89": "Entertainment",
    "S90": "Diversified",
}

CODE = re.compile(r"^\s*([A-S]\d{2})")


def english(label) -> str:
    """The industry as a reader sees it: the CSRC division's English name and code, or the label as given."""
    text = "Unknown" if label is None else str(label)
    found = CODE.match(text)
    return f"{CSRC_DIVISIONS[found.group(1)]} ({found.group(1)})" if found and found.group(1) in CSRC_DIVISIONS else text
