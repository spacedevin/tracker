// Runs inside the logged-in /in/<me>/details/experience/ page and returns every position.
// LinkedIn's class names are obfuscated, so this keys off the owner's per-position edit links
// (componentkey "<user>_position_<id>_edit") and parses the text of the block around each one.
() => {
  const DATES = /^(\w{3} \d{4}|\d{4}) - (Present|\w{3} \d{4}|\d{4})( · .*)?$/
  const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' }
  const day = (s) => { const m = s.match(/^(\w{3}) (\d{4})$/); return m ? `${m[2]}-${MONTHS[m[1]]}-01` : /^\d{4}$/.test(s) ? `${s}-01-01` : null }
  const lines = (el) => el.innerText.split('\n').map((s) => s.trim()).filter(Boolean)
  const edits = [...document.querySelectorAll('[componentkey*="_position_"][componentkey$="_edit"]')]
  return edits.map((a) => {
    const id = a.getAttribute('componentkey').match(/_position_(\d+)_edit/)[1]
    let block = a.parentElement
    const dates = (el) => lines(el).filter((l) => DATES.test(l)).length
    while (block && !dates(block)) block = block.parentElement
    // grouped roles keep their description a few levels up; stop before the block holds a second role
    while (block.parentElement && dates(block.parentElement) === 1) block = block.parentElement
    const L = lines(block)
    const di = L.findIndex((l) => DATES.test(l))
    const [, from, to] = L[di].match(DATES)
    const head = L.slice(0, di)
    let title = head[0], company = head[1] || null, type = null
    if (company && company.includes(' · ')) [company, type] = company.split(' · ')
    if (!company) {
      // grouped roles (several titles at one company): the company is the group's first line
      let g = block.parentElement
      while (g && !(g.getAttribute('componentkey') || '').startsWith('entity-collection-item')) g = g.parentElement
      const G = g ? lines(g) : []
      company = G[0] || null
      if (G[1] && /·/.test(G[1])) type = G[1].split(' · ')[0]
    }
    let rest = L.slice(di + 1)
    const location = rest[0] && !/[.!?]$/.test(rest[0]) && rest[0].length < 80 && !/^Present$/.test(rest[0]) ? rest.shift() : null
    rest = rest.filter((l) => l !== 'Present' && !/^Edit /.test(l))
    const skillsLine = rest.find((l) => /^(Skills: )?.+ and \+\d+ skills$|^Skills: /.test(l))
    const description = rest.filter((l) => l !== skillsLine)
    return { id, title, company, type, start: day(from), end: to === 'Present' ? null : day(to), location, description }
  })
}
