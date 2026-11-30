const app = document.getElementById('app')
const res = await fetch('/api/projects')
const projects = await res.json()
app.textContent = `${projects.length} project(s). The recorder interface is not built yet.`
