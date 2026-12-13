const cyrillic = "абвгдђежзијклљмнњопрстћуфхцчџш";
const latin = ["a","b","v","g","d","đ","e","ž","z","i","j","k","l","lj","m","n","nj","o","p","r","s","t","ć","u","f","h","c","č","dž","š"];

export function translate(value) {
  return value.replace(/\p{L}+/gu, (word) => {
    const allCaps = word === word.toUpperCase();
    return Array.from(word, (letter) => {
      const lower = letter.toLowerCase();
      const target = latin[cyrillic.indexOf(lower)];
      if (!target || letter === lower) return target ?? letter;
      return allCaps ? target.toUpperCase() : target[0].toUpperCase() + target.slice(1);
    }).join("");
  });
}

const plurals = new Intl.PluralRules("sr");
const counts = {
  lesson: { one: "час", few: "часа", other: "часова" },
  grade: { one: "оцена", few: "оцене", other: "оцена" },
  absence: { one: "изостанак", few: "изостанка", other: "изостанака" },
};

export function countLabel(value, kind) {
  const category = plurals.select(value);
  return value + " " + counts[kind][category === "one" || category === "few" ? category : "other"];
}
