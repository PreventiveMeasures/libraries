// A refusal of input pod does not take, never guessed around.
export class PodError extends Error {
  constructor(detail, where, options) {
    super(where === undefined ? detail : `${where}: ${detail}`, options)
    this.name = 'PodError'
    this.where = where
  }
}

export const quote = (text) => JSON.stringify(text)
