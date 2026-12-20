import { describe, it, expect } from 'vitest'
import { stripSignOff } from '../sign-off'

// The company signature is added to every email, so a sign-off in the body would make two

describe('taking a sign-off off an email body', () => {
  it('takes off a closing and the name, company and contact lines under it', () => {
    expect(stripSignOff('Hi Casey,\n\nThursday at 8am works.\n\nKind regards,\nIRC')).toBe('Hi Casey,\n\nThursday at 8am works.')
    expect(stripSignOff('Hi Casey,\n\nAll booked.\n\nCheers,\nKyle\nInsurance Repair Co\nPh: 0412 345 678\n\n')).toBe('Hi Casey,\n\nAll booked.')
    expect(stripSignOff('Hi Casey,\n\nAll booked.\n\nRegards')).toBe('Hi Casey,\n\nAll booked.')
    expect(stripSignOff('Hi,\n\nSee attached.\n\nThanks,\nThe IRC team')).toBe('Hi,\n\nSee attached.')
  })

  it('leaves the message itself alone', () => {
    const body = 'Hi Casey,\n\nThanks for your patience while we sort the tiles out.'
    expect(stripSignOff(body)).toBe(body)
    expect(stripSignOff('Hi Casey,\n\nAll booked for Monday. Thanks!')).toBe('Hi Casey,\n\nAll booked for Monday. Thanks!')
    expect(stripSignOff('Hi Casey,\n\nAll booked for Monday.\n\nThanks!')).toBe('Hi Casey,\n\nAll booked for Monday.\n\nThanks!')
    expect(stripSignOff('Regards the leak — can you send photos of the ceiling under the bathroom please?')).toBe('Regards the leak — can you send photos of the ceiling under the bathroom please?')
    expect(stripSignOff('')).toBe('')
  })
})
