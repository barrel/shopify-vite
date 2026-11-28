import '@/styles/components/announcement.scss'

const element = document.createElement('p')
element.className = 'announcement'
element.textContent = 'Loaded through a nested import chain'
document.body.prepend(element)
